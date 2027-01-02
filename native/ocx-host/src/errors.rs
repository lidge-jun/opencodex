//! Exhaustive typed error hierarchy for `ocx-host`.
//!
//! Every match across [`HostError`] and its sub-enums enumerates all variants
//! explicitly without wildcard catch-all arms, and every formatted error scrubs
//! secrets through [`crate::secret::redact_text`].

use std::fmt;
use std::io;

use hyper::{Response, StatusCode};

use crate::management::{RespBody, error_json_response, not_found_response, unauthorized_response};
use crate::secret::redact_text;
use crate::turn_guard::error_with_request_id;
use crate::upstream_http::UpstreamError;

#[derive(Clone, PartialEq, Eq)]
pub enum ConfigError {
    Parse(String),
    UnsupportedFeature { feature: String },
    MissingDefaultProvider { provider: String },
    InvalidProviderUrl { provider: String, detail: String },
    CleartextCredentialRefused { provider: String, host: String },
    InvalidAuthMode { provider: String, mode: String },
    InvalidRetryAttempts { provider: String, attempts: u32 },
    InvalidTrustedProxy { detail: String },
    EmptyModel,
    UnknownProvider { provider: String },
    UnknownDefaultProvider { provider: String },
    UnknownCombo { combo: String },
    UnknownComboProvider { combo: String, provider: String },
    EmptyComboTargets { combo: String },
    AmbiguousModel { model: String },
    UnresolvedModel { model: String },
}

#[derive(Clone, PartialEq, Eq)]
pub enum AuthError {
    EmptyToken,
    InvalidHeaderChars,
    TokenSymlink,
    TokenNotRegularFile,
    TokenTooLarge { max_bytes: u64 },
    TokenSymlinkRace,
    TokenInsecurePermissions,
    TokenInvalidUtf8,
    TokenLegacyHexFormat,
    TokenInvalidFormat,
    Unauthorized,
    ForbiddenHost,
    ForbiddenOrigin,
    ForbiddenPeer,
}

pub enum BindError {
    NonLoopbackAddress { host: String },
    HomeAlreadyLocked,
    SpendLedgerBusy,
    HomeHolderRunning,
    HomeLeaseUnavailable { detail: String },
    BindFailed(io::Error),
    LocalAddrFailed(io::Error),
}

#[derive(Clone, PartialEq, Eq)]
pub enum RequestBodyError {
    Draining,
    UnsupportedMediaType,
    TooLarge,
    CapacityExhausted,
    ReadFailed,
    ReadTimeout,
    InvalidJson,
    MissingModel,
}

#[derive(Clone, PartialEq, Eq)]
pub enum RouteError {
    NotFound { method: String, path: String },
    MalformedUsageQuery,
    UnsupportedUsageFilter,
}

#[derive(Clone, PartialEq, Eq)]
pub enum UsageLogError {
    CreateDir { request_id: String, detail: String },
    Open { request_id: String, detail: String },
    TailFrame { request_id: String, detail: String },
    Write { request_id: String, detail: String },
    Serialize { request_id: String, detail: String },
    Read { detail: String },
    FlushTimeout { unconfirmed: u64 },
    QueueDropped { request_id: String },
    WorkerSpawn { detail: String },
}

pub enum HostError {
    Config(ConfigError),
    Auth(AuthError),
    Bind(BindError),
    RequestBody(RequestBodyError),
    Route(RouteError),
    Upstream(UpstreamError),
    UsageLog(UsageLogError),
    Io(io::Error),
}

impl From<ConfigError> for HostError {
    fn from(err: ConfigError) -> Self {
        Self::Config(err)
    }
}

impl From<AuthError> for HostError {
    fn from(err: AuthError) -> Self {
        Self::Auth(err)
    }
}

impl From<BindError> for HostError {
    fn from(err: BindError) -> Self {
        Self::Bind(err)
    }
}

impl From<RequestBodyError> for HostError {
    fn from(err: RequestBodyError) -> Self {
        Self::RequestBody(err)
    }
}

impl From<RouteError> for HostError {
    fn from(err: RouteError) -> Self {
        Self::Route(err)
    }
}

impl From<UpstreamError> for HostError {
    fn from(err: UpstreamError) -> Self {
        Self::Upstream(err)
    }
}

impl From<UsageLogError> for HostError {
    fn from(err: UsageLogError) -> Self {
        Self::UsageLog(err)
    }
}

impl From<io::Error> for HostError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

impl From<HostError> for io::Error {
    fn from(err: HostError) -> Self {
        let kind = err.kind();
        io::Error::new(kind, err.to_string())
    }
}

impl HostError {
    pub fn kind(&self) -> io::ErrorKind {
        match self {
            Self::Config(err) => err.kind(),
            Self::Auth(err) => err.kind(),
            Self::Bind(err) => err.kind(),
            Self::RequestBody(err) => err.kind(),
            Self::Route(err) => err.kind(),
            Self::Upstream(err) => upstream_error_kind(err),
            Self::UsageLog(err) => err.kind(),
            Self::Io(err) => err.kind(),
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::Config(err) => err.status_code(),
            Self::Auth(err) => err.status_code(),
            Self::Bind(err) => err.status_code(),
            Self::RequestBody(err) => err.status_code(),
            Self::Route(err) => err.status_code(),
            Self::Upstream(err) => upstream_status_code(err),
            Self::UsageLog(err) => err.status_code(),
            Self::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            Self::Config(err) => err.error_type(),
            Self::Auth(err) => err.error_type(),
            Self::Bind(err) => err.error_type(),
            Self::RequestBody(err) => err.error_type(),
            Self::Route(err) => err.error_type(),
            Self::Upstream(err) => upstream_error_type(err),
            Self::UsageLog(err) => err.error_type(),
            Self::Io(_) => "internal_error",
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            Self::Config(err) => err.error_code(),
            Self::Auth(err) => err.error_code(),
            Self::Bind(err) => err.error_code(),
            Self::RequestBody(err) => err.error_code(),
            Self::Route(err) => err.error_code(),
            Self::Upstream(err) => upstream_error_code(err),
            Self::UsageLog(err) => err.error_code(),
            Self::Io(_) => "io_error",
        }
    }

    pub fn to_http_response(&self, request_id: Option<&str>) -> Response<RespBody> {
        match self {
            Self::Auth(AuthError::Unauthorized) => unauthorized_response(),
            Self::Route(RouteError::NotFound { method, path }) => not_found_response(method, path),
            Self::Config(_)
            | Self::Auth(
                AuthError::EmptyToken
                | AuthError::InvalidHeaderChars
                | AuthError::TokenSymlink
                | AuthError::TokenNotRegularFile
                | AuthError::TokenTooLarge { .. }
                | AuthError::TokenSymlinkRace
                | AuthError::TokenInsecurePermissions
                | AuthError::TokenInvalidUtf8
                | AuthError::TokenLegacyHexFormat
                | AuthError::TokenInvalidFormat
                | AuthError::ForbiddenHost
                | AuthError::ForbiddenOrigin
                | AuthError::ForbiddenPeer,
            )
            | Self::Bind(_)
            | Self::RequestBody(_)
            | Self::Route(RouteError::MalformedUsageQuery | RouteError::UnsupportedUsageFilter)
            | Self::Upstream(_)
            | Self::UsageLog(_)
            | Self::Io(_) => {
                let message = self.to_string();
                match request_id {
                    Some(req_id) => error_with_request_id(
                        self.status_code(),
                        req_id,
                        self.error_type(),
                        &message,
                    ),
                    None => error_json_response(self.status_code(), self.error_type(), &message),
                }
            }
        }
    }
}

impl ConfigError {
    pub fn kind(&self) -> io::ErrorKind {
        match self {
            Self::Parse(_)
            | Self::UnsupportedFeature { .. }
            | Self::MissingDefaultProvider { .. }
            | Self::InvalidProviderUrl { .. }
            | Self::CleartextCredentialRefused { .. }
            | Self::InvalidAuthMode { .. }
            | Self::InvalidRetryAttempts { .. }
            | Self::InvalidTrustedProxy { .. }
            | Self::EmptyModel
            | Self::UnknownProvider { .. }
            | Self::UnknownDefaultProvider { .. }
            | Self::UnknownCombo { .. }
            | Self::UnknownComboProvider { .. }
            | Self::EmptyComboTargets { .. }
            | Self::AmbiguousModel { .. }
            | Self::UnresolvedModel { .. } => io::ErrorKind::InvalidInput,
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::Parse(_)
            | Self::UnsupportedFeature { .. }
            | Self::MissingDefaultProvider { .. }
            | Self::InvalidProviderUrl { .. }
            | Self::CleartextCredentialRefused { .. }
            | Self::InvalidAuthMode { .. }
            | Self::InvalidRetryAttempts { .. }
            | Self::InvalidTrustedProxy { .. }
            | Self::EmptyModel
            | Self::UnknownProvider { .. }
            | Self::UnknownDefaultProvider { .. }
            | Self::UnknownCombo { .. }
            | Self::UnknownComboProvider { .. }
            | Self::EmptyComboTargets { .. }
            | Self::AmbiguousModel { .. }
            | Self::UnresolvedModel { .. } => StatusCode::BAD_REQUEST,
        }
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            Self::Parse(_)
            | Self::UnsupportedFeature { .. }
            | Self::MissingDefaultProvider { .. }
            | Self::InvalidProviderUrl { .. }
            | Self::CleartextCredentialRefused { .. }
            | Self::InvalidAuthMode { .. }
            | Self::InvalidRetryAttempts { .. }
            | Self::InvalidTrustedProxy { .. }
            | Self::EmptyModel
            | Self::UnknownProvider { .. }
            | Self::UnknownDefaultProvider { .. }
            | Self::UnknownCombo { .. }
            | Self::UnknownComboProvider { .. }
            | Self::EmptyComboTargets { .. }
            | Self::AmbiguousModel { .. }
            | Self::UnresolvedModel { .. } => "invalid_request_error",
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            Self::Parse(_) => "config_parse_error",
            Self::UnsupportedFeature { .. } => "unsupported_feature",
            Self::MissingDefaultProvider { .. } => "missing_default_provider",
            Self::InvalidProviderUrl { .. } => "invalid_provider_url",
            Self::CleartextCredentialRefused { .. } => "cleartext_credential_refused",
            Self::InvalidAuthMode { .. } => "invalid_auth_mode",
            Self::InvalidRetryAttempts { .. } => "invalid_retry_attempts",
            Self::InvalidTrustedProxy { .. } => "invalid_trusted_proxy",
            Self::EmptyModel => "empty_model",
            Self::UnknownProvider { .. } => "unknown_provider",
            Self::UnknownDefaultProvider { .. } => "unknown_default_provider",
            Self::UnknownCombo { .. } => "unknown_combo",
            Self::UnknownComboProvider { .. } => "unknown_combo_provider",
            Self::EmptyComboTargets { .. } => "empty_combo_targets",
            Self::AmbiguousModel { .. } => "ambiguous_model",
            Self::UnresolvedModel { .. } => "unresolved_model",
        }
    }
}

impl AuthError {
    pub fn kind(&self) -> io::ErrorKind {
        match self {
            Self::EmptyToken
            | Self::InvalidHeaderChars
            | Self::TokenSymlink
            | Self::TokenNotRegularFile
            | Self::TokenTooLarge { .. }
            | Self::TokenSymlinkRace
            | Self::TokenInvalidUtf8
            | Self::TokenLegacyHexFormat
            | Self::TokenInvalidFormat => io::ErrorKind::InvalidData,
            Self::TokenInsecurePermissions
            | Self::Unauthorized
            | Self::ForbiddenHost
            | Self::ForbiddenOrigin
            | Self::ForbiddenPeer => io::ErrorKind::PermissionDenied,
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::EmptyToken
            | Self::InvalidHeaderChars
            | Self::TokenSymlink
            | Self::TokenNotRegularFile
            | Self::TokenTooLarge { .. }
            | Self::TokenSymlinkRace
            | Self::TokenInsecurePermissions
            | Self::TokenInvalidUtf8
            | Self::TokenLegacyHexFormat
            | Self::TokenInvalidFormat => StatusCode::INTERNAL_SERVER_ERROR,
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::ForbiddenHost | Self::ForbiddenOrigin | Self::ForbiddenPeer => {
                StatusCode::FORBIDDEN
            }
        }
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            Self::EmptyToken
            | Self::InvalidHeaderChars
            | Self::TokenSymlink
            | Self::TokenNotRegularFile
            | Self::TokenTooLarge { .. }
            | Self::TokenSymlinkRace
            | Self::TokenInsecurePermissions
            | Self::TokenInvalidUtf8
            | Self::TokenLegacyHexFormat
            | Self::TokenInvalidFormat => "auth_config_error",
            Self::Unauthorized => "unauthorized",
            Self::ForbiddenHost => "forbidden_host",
            Self::ForbiddenOrigin => "forbidden_origin",
            Self::ForbiddenPeer => "forbidden_peer",
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            Self::EmptyToken => "empty_admin_token",
            Self::InvalidHeaderChars => "invalid_admin_token_chars",
            Self::TokenSymlink => "admin_token_symlink",
            Self::TokenNotRegularFile => "admin_token_not_regular_file",
            Self::TokenTooLarge { .. } => "admin_token_too_large",
            Self::TokenSymlinkRace => "admin_token_symlink_race",
            Self::TokenInsecurePermissions => "admin_token_insecure_permissions",
            Self::TokenInvalidUtf8 => "admin_token_invalid_utf8",
            Self::TokenLegacyHexFormat => "admin_token_legacy_hex",
            Self::TokenInvalidFormat => "admin_token_invalid_format",
            Self::Unauthorized => "unauthorized",
            Self::ForbiddenHost => "forbidden_host",
            Self::ForbiddenOrigin => "forbidden_origin",
            Self::ForbiddenPeer => "forbidden_peer",
        }
    }
}

impl BindError {
    pub fn kind(&self) -> io::ErrorKind {
        match self {
            Self::NonLoopbackAddress { .. } => io::ErrorKind::InvalidInput,
            Self::HomeAlreadyLocked
            | Self::SpendLedgerBusy
            | Self::HomeHolderRunning
            | Self::HomeLeaseUnavailable { .. } => io::ErrorKind::Other,
            Self::BindFailed(err) | Self::LocalAddrFailed(err) => err.kind(),
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::NonLoopbackAddress { .. }
            | Self::HomeAlreadyLocked
            | Self::SpendLedgerBusy
            | Self::HomeHolderRunning
            | Self::HomeLeaseUnavailable { .. }
            | Self::BindFailed(_)
            | Self::LocalAddrFailed(_) => StatusCode::SERVICE_UNAVAILABLE,
        }
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            Self::NonLoopbackAddress { .. } => "invalid_bind_address",
            Self::HomeAlreadyLocked
            | Self::SpendLedgerBusy
            | Self::HomeHolderRunning
            | Self::HomeLeaseUnavailable { .. } => "home_locked",
            Self::BindFailed(_) | Self::LocalAddrFailed(_) => "bind_error",
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            Self::NonLoopbackAddress { .. } => "non_loopback_bind",
            Self::HomeAlreadyLocked => "home_already_locked",
            Self::SpendLedgerBusy => "spend_ledger_busy",
            Self::HomeHolderRunning => "home_holder_running",
            Self::HomeLeaseUnavailable { .. } => "home_lease_unavailable",
            Self::BindFailed(_) => "bind_failed",
            Self::LocalAddrFailed(_) => "local_addr_failed",
        }
    }
}

impl RequestBodyError {
    pub fn kind(&self) -> io::ErrorKind {
        match self {
            Self::Draining | Self::CapacityExhausted => io::ErrorKind::WouldBlock,
            Self::UnsupportedMediaType
            | Self::TooLarge
            | Self::InvalidJson
            | Self::MissingModel => io::ErrorKind::InvalidInput,
            Self::ReadFailed => io::ErrorKind::UnexpectedEof,
            Self::ReadTimeout => io::ErrorKind::TimedOut,
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::Draining | Self::CapacityExhausted => StatusCode::SERVICE_UNAVAILABLE,
            Self::UnsupportedMediaType => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::ReadFailed | Self::InvalidJson | Self::MissingModel => StatusCode::BAD_REQUEST,
            Self::ReadTimeout => StatusCode::REQUEST_TIMEOUT,
        }
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            Self::Draining => "server_draining",
            Self::UnsupportedMediaType => "unsupported_media_type",
            Self::TooLarge => "payload_too_large",
            Self::CapacityExhausted => "server_overloaded",
            Self::ReadFailed | Self::InvalidJson | Self::MissingModel => "invalid_request_error",
            Self::ReadTimeout => "request_timeout",
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            Self::Draining => "server_draining",
            Self::UnsupportedMediaType => "unsupported_media_type",
            Self::TooLarge => "payload_too_large",
            Self::CapacityExhausted => "server_overloaded",
            Self::ReadFailed => "request_body_read_failed",
            Self::ReadTimeout => "request_timeout",
            Self::InvalidJson => "invalid_json",
            Self::MissingModel => "missing_model",
        }
    }
}

impl RouteError {
    pub fn kind(&self) -> io::ErrorKind {
        match self {
            Self::NotFound { .. } => io::ErrorKind::NotFound,
            Self::MalformedUsageQuery | Self::UnsupportedUsageFilter => io::ErrorKind::InvalidInput,
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::NotFound { .. } => StatusCode::NOT_FOUND,
            Self::MalformedUsageQuery | Self::UnsupportedUsageFilter => StatusCode::BAD_REQUEST,
        }
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            Self::NotFound { .. } => "not_found",
            Self::MalformedUsageQuery | Self::UnsupportedUsageFilter => "unsupported_filter",
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            Self::NotFound { .. } => "not_found",
            Self::MalformedUsageQuery => "malformed_usage_query",
            Self::UnsupportedUsageFilter => "unsupported_usage_filter",
        }
    }
}

impl UsageLogError {
    pub fn kind(&self) -> io::ErrorKind {
        match self {
            Self::CreateDir { .. }
            | Self::Open { .. }
            | Self::TailFrame { .. }
            | Self::Write { .. }
            | Self::Read { .. }
            | Self::WorkerSpawn { .. } => io::ErrorKind::Other,
            Self::Serialize { .. } => io::ErrorKind::InvalidData,
            Self::FlushTimeout { .. } => io::ErrorKind::TimedOut,
            Self::QueueDropped { .. } => io::ErrorKind::WouldBlock,
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::CreateDir { .. }
            | Self::Open { .. }
            | Self::TailFrame { .. }
            | Self::Write { .. }
            | Self::Serialize { .. }
            | Self::Read { .. }
            | Self::FlushTimeout { .. }
            | Self::QueueDropped { .. }
            | Self::WorkerSpawn { .. } => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            Self::CreateDir { .. }
            | Self::Open { .. }
            | Self::TailFrame { .. }
            | Self::Write { .. }
            | Self::Serialize { .. }
            | Self::Read { .. }
            | Self::FlushTimeout { .. }
            | Self::QueueDropped { .. }
            | Self::WorkerSpawn { .. } => "usage_log_error",
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            Self::CreateDir { .. } => "usage_log_create_dir",
            Self::Open { .. } => "usage_log_open",
            Self::TailFrame { .. } => "usage_log_tail_frame",
            Self::Write { .. } => "usage_log_write",
            Self::Serialize { .. } => "usage_log_serialize",
            Self::Read { .. } => "usage_log_read",
            Self::FlushTimeout { .. } => "usage_log_flush_timeout",
            Self::QueueDropped { .. } => "usage_log_queue_dropped",
            Self::WorkerSpawn { .. } => "usage_log_worker_spawn",
        }
    }
}

fn upstream_error_kind(err: &UpstreamError) -> io::ErrorKind {
    match err {
        UpstreamError::InvalidUrl(_) => io::ErrorKind::InvalidInput,
        UpstreamError::Connect(_) => io::ErrorKind::ConnectionRefused,
        UpstreamError::Protocol(_) | UpstreamError::AmbiguousSend(_) => io::ErrorKind::Other,
        UpstreamError::Cancelled => io::ErrorKind::Interrupted,
    }
}

fn upstream_status_code(err: &UpstreamError) -> StatusCode {
    match err {
        UpstreamError::InvalidUrl(_)
        | UpstreamError::Connect(_)
        | UpstreamError::Protocol(_)
        | UpstreamError::AmbiguousSend(_) => StatusCode::BAD_GATEWAY,
        UpstreamError::Cancelled => StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_REQUEST),
    }
}

fn upstream_error_type(err: &UpstreamError) -> &'static str {
    match err {
        UpstreamError::InvalidUrl(_)
        | UpstreamError::Connect(_)
        | UpstreamError::Protocol(_)
        | UpstreamError::AmbiguousSend(_) => "upstream_error",
        UpstreamError::Cancelled => "client_cancel",
    }
}

fn upstream_error_code(err: &UpstreamError) -> &'static str {
    match err {
        UpstreamError::InvalidUrl(_) => "invalid_upstream_url",
        UpstreamError::Connect(_) => "upstream_connect_error",
        UpstreamError::Protocol(_) => "upstream_protocol_error",
        UpstreamError::AmbiguousSend(_) => "upstream_ambiguous_send",
        UpstreamError::Cancelled => "client_cancel",
    }
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let raw = match self {
            Self::Parse(detail) => format!("invalid config.json: {detail}"),
            Self::UnsupportedFeature { feature } => {
                format!("unsupported in ocx-host M1: {feature}")
            }
            Self::MissingDefaultProvider { provider } => {
                format!("defaultProvider '{provider}' does not exist in providers")
            }
            Self::InvalidProviderUrl { provider, detail } => {
                format!("unsupported in ocx-host M1: provider '{provider}' baseUrl: {detail}")
            }
            Self::CleartextCredentialRefused { provider, host } => {
                format!(
                    "refusing cleartext HTTP with bearer apiKey for non-loopback provider '{provider}' host '{host}'"
                )
            }
            Self::InvalidAuthMode { provider, mode } => {
                format!(
                    "unsupported in ocx-host M1: provider '{provider}' authMode '{mode}' (only 'key' is supported)"
                )
            }
            Self::InvalidRetryAttempts { provider, attempts } => {
                format!(
                    "invalid provider '{provider}' transientRetryOn5xx.attempts {attempts} (must be 1..=10)"
                )
            }
            Self::InvalidTrustedProxy { detail } => format!("dashboardTrustedProxy: {detail}"),
            Self::EmptyModel => "request model must not be empty".to_owned(),
            Self::UnknownProvider { provider } => format!("unknown provider '{provider}'"),
            Self::UnknownDefaultProvider { provider } => {
                format!("unknown defaultProvider '{provider}'")
            }
            Self::UnknownCombo { combo } => format!("unknown combo '{combo}'"),
            Self::UnknownComboProvider { combo, provider } => {
                format!("combo '{combo}' references unknown provider '{provider}'")
            }
            Self::EmptyComboTargets { combo } => format!("combo '{combo}' has no targets"),
            Self::AmbiguousModel { model } => format!("ambiguous model id \"{model}\""),
            Self::UnresolvedModel { model } => format!("unable to resolve model '{model}'"),
        };
        f.write_str(&redact_text(&raw))
    }
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let msg = match self {
            Self::EmptyToken => "admin token must not be empty".to_owned(),
            Self::InvalidHeaderChars => {
                "admin token must contain only visible ASCII HTTP header characters".to_owned()
            }
            Self::TokenSymlink => "admin-api-token must not be a symlink".to_owned(),
            Self::TokenNotRegularFile => "admin-api-token must be a regular file".to_owned(),
            Self::TokenTooLarge { max_bytes } => {
                format!("admin-api-token exceeds {max_bytes} byte limit")
            }
            Self::TokenSymlinkRace => {
                "admin-api-token changed during open (possible symlink race)".to_owned()
            }
            Self::TokenInsecurePermissions => {
                "admin-api-token has insecure permissions (must not be group/world accessible); replace token file".to_owned()
            }
            Self::TokenInvalidUtf8 => "admin-api-token is not valid UTF-8".to_owned(),
            Self::TokenLegacyHexFormat => "admin-api-token contains a legacy 64-character hex token; remove admin-api-token to regenerate an ocx_admin_ token or set OPENCODEX_ADMIN_AUTH_TOKEN".to_owned(),
            Self::TokenInvalidFormat => "admin-api-token is invalid (expected ocx_admin_ followed by 43 base64url characters); remove admin-api-token to regenerate or set OPENCODEX_ADMIN_AUTH_TOKEN".to_owned(),
            Self::Unauthorized => "opencodex admin token required".to_owned(),
            Self::ForbiddenHost => "Non-loopback or invalid Host header rejected".to_owned(),
            Self::ForbiddenOrigin => "Cross-origin request rejected".to_owned(),
            Self::ForbiddenPeer => "Dashboard reads require a local client".to_owned(),
        };
        f.write_str(&msg)
    }
}

impl fmt::Display for BindError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let raw = match self {
            Self::NonLoopbackAddress { host } => {
                format!("refusing non-loopback bind address '{host}'")
            }
            Self::HomeAlreadyLocked => {
                "another OpenCodex process is already serving this home directory".to_owned()
            }
            Self::SpendLedgerBusy => {
                "another OpenCodex process already owns this spend ledger (spend-ledger-owner.sqlite)".to_owned()
            }
            Self::HomeHolderRunning => {
                "the previous owner of this OpenCodex home is still running although its lock is gone; stop that process and retry".to_owned()
            }
            Self::HomeLeaseUnavailable { detail } => {
                format!("the OpenCodex home lease could not be opened safely: {detail}")
            }
            Self::BindFailed(err) => format!("failed to bind listener: {err}"),
            Self::LocalAddrFailed(err) => format!("failed to inspect listener address: {err}"),
        };
        f.write_str(&redact_text(&raw))
    }
}

impl fmt::Display for RequestBodyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let msg = match self {
            Self::Draining => "Server is shutting down",
            Self::UnsupportedMediaType => "Content-Type must be application/json",
            Self::TooLarge => "Request body exceeds maximum size",
            Self::CapacityExhausted => "Request body capacity exhausted",
            Self::ReadFailed => "Failed to read request body",
            Self::ReadTimeout => "Timed out reading request body",
            Self::InvalidJson => "Request body must be a valid JSON object",
            Self::MissingModel => "Missing required 'model' field",
        };
        f.write_str(msg)
    }
}

impl fmt::Display for RouteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let raw = match self {
            Self::NotFound { method, path } => format!("Unknown endpoint: {method} {path}"),
            Self::MalformedUsageQuery => "Malformed query encoding on /api/usage".to_owned(),
            Self::UnsupportedUsageFilter => {
                "ocx-host /api/usage supports range=today|7d|30d|all and surface=all".to_owned()
            }
        };
        f.write_str(&redact_text(&raw))
    }
}

impl fmt::Display for UsageLogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let raw = match self {
            Self::CreateDir { request_id, detail } => {
                format!("failed to create usage.jsonl dir for request_id={request_id}: {detail}")
            }
            Self::Open { request_id, detail } => {
                format!("failed to open usage.jsonl for request_id={request_id}: {detail}")
            }
            Self::TailFrame { request_id, detail } => {
                format!("failed to frame usage.jsonl tail for request_id={request_id}: {detail}")
            }
            Self::Write { request_id, detail } => {
                format!("failed to write usage.jsonl for request_id={request_id}: {detail}")
            }
            Self::Serialize { request_id, detail } => {
                format!(
                    "failed to serialize usage.jsonl entry for request_id={request_id}: {detail}"
                )
            }
            Self::Read { detail } => format!("usage.jsonl could not be read: {detail}"),
            Self::FlushTimeout { unconfirmed } => {
                format!("usage.jsonl flush timed out with {unconfirmed} unconfirmed entries")
            }
            Self::QueueDropped { request_id } => {
                format!("usage.jsonl writer dropped entry for request_id={request_id}")
            }
            Self::WorkerSpawn { detail } => {
                format!("failed to spawn usage.jsonl writer thread: {detail}")
            }
        };
        f.write_str(&redact_text(&raw))
    }
}

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Config(err) => fmt::Display::fmt(err, f),
            Self::Auth(err) => fmt::Display::fmt(err, f),
            Self::Bind(err) => fmt::Display::fmt(err, f),
            Self::RequestBody(err) => fmt::Display::fmt(err, f),
            Self::Route(err) => fmt::Display::fmt(err, f),
            Self::Upstream(err) => f.write_str(&redact_text(&err.to_string())),
            Self::UsageLog(err) => fmt::Display::fmt(err, f),
            Self::Io(err) => f.write_str(&redact_text(&err.to_string())),
        }
    }
}

impl fmt::Debug for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ConfigError({}: {})", self.error_code(), self)
    }
}

impl fmt::Debug for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "AuthError({}: {})", self.error_code(), self)
    }
}

impl fmt::Debug for BindError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "BindError({}: {})", self.error_code(), self)
    }
}

impl fmt::Debug for RequestBodyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "RequestBodyError({}: {})", self.error_code(), self)
    }
}

impl fmt::Debug for RouteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "RouteError({}: {})", self.error_code(), self)
    }
}

impl fmt::Debug for UsageLogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "UsageLogError({}: {})", self.error_code(), self)
    }
}

impl fmt::Debug for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "HostError({}: {})", self.error_code(), self)
    }
}

impl std::error::Error for ConfigError {}
impl std::error::Error for AuthError {}
impl std::error::Error for BindError {}
impl std::error::Error for RequestBodyError {}
impl std::error::Error for RouteError {}
impl std::error::Error for UsageLogError {}
impl std::error::Error for HostError {}

#[cfg(test)]
mod tests {
    use hyper::StatusCode;

    use super::{AuthError, BindError, ConfigError, HostError, RequestBodyError, RouteError};

    #[test]
    fn exhaustive_host_error_status_and_redaction() {
        let err = HostError::from(ConfigError::InvalidProviderUrl {
            provider: "p1".to_owned(),
            detail: "invalid authority 'http://u:super-secret-pass@127.0.0.1:9000'".to_owned(),
        });
        assert_eq!(err.status_code(), StatusCode::BAD_REQUEST);
        assert_eq!(err.error_code(), "invalid_provider_url");
        let rendered = format!("{err} | {err:?}");
        assert!(!rendered.contains("super-secret-pass"));
        assert!(rendered.contains("[REDACTED]"));

        assert_eq!(
            HostError::from(AuthError::Unauthorized).status_code(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            HostError::from(AuthError::ForbiddenHost).status_code(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            HostError::from(BindError::NonLoopbackAddress {
                host: "0.0.0.0".to_owned()
            })
            .kind(),
            std::io::ErrorKind::InvalidInput
        );
        assert_eq!(
            HostError::from(RequestBodyError::TooLarge).status_code(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(
            HostError::from(RouteError::NotFound {
                method: "GET".to_owned(),
                path: "/nope".to_owned()
            })
            .status_code(),
            StatusCode::NOT_FOUND
        );
    }
}
