//! Configuration, request, outcome, and fixed-text error types for `ocx-acp`.

use std::collections::BTreeMap;
use std::fmt;
use std::path::PathBuf;
use std::time::Duration;

use crate::env::ProxyConfig;
use crate::policy::{PolicyRefusal, PolicySignals};
use crate::pool::{ChatMessage, PoolLimits, SessionOwnerKey};
use crate::process::ReapOptions;
use crate::protocol::{AcpFailureCode, AcpUsage, TurnEvent};
use crate::stderr::StderrStats;

pub const AGY_ACP_IDENTITY_URL: &str = "https://antigravity.google/docs/cli/acp";
pub const AGY_ACP_ARGS: &[&str] = &["acp", "--sandbox"];
pub const AGY_ACP_CANCEL_GRACE: Duration = Duration::from_millis(1500);
/// Process environment variable carrying the delegation opt-in.
pub const AGY_ACP_DELEGATION_ENV: &str = "OCX_AGY_ACP_DELEGATION";

/// The delegation decision for an environment value: only an exact `"1"` opts in
/// (`delegation_value` in `desktop/src-tauri/src/sidecar.rs`, `bin/ocx.mjs`).
pub fn delegation_opt_in_from_value(value: Option<&str>) -> bool {
    value == Some("1")
}

/// Read the opt-in from this process's environment, once, at startup. A non-UTF-8 or
/// absent value is no opt-in. Project dotenv files are the launcher's concern.
pub fn delegation_opt_in_from_process_env() -> bool {
    delegation_opt_in_from_value(std::env::var(AGY_ACP_DELEGATION_ENV).ok().as_deref())
}

#[derive(Debug, Clone)]
pub struct AcpClientConfig {
    pub binary: PathBuf,
    pub opencodex_home: PathBuf,
    pub temp_root: Option<PathBuf>,
    pub client_version: String,
    pub proxy: ProxyConfig,
    /// Optional host env override so tests can inject denied vars without mutating global env.
    pub host_env_override: Option<BTreeMap<String, String>>,
    /// Process-level `OCX_AGY_ACP_DELEGATION=1` opt-in, set by the host from
    /// [`delegation_opt_in_from_process_env`]. Defaults to `false`; requests cannot set it.
    pub delegation_opt_in: bool,
    pub turn_timeout: Duration,
    pub version_timeout: Duration,
    pub cancel_grace: Duration,
    pub kill_grace: Duration,
    pub reap_timeout: Duration,
    pub pool_limits: PoolLimits,
}

impl AcpClientConfig {
    pub fn new(binary: impl Into<PathBuf>, opencodex_home: impl Into<PathBuf>) -> Self {
        Self {
            binary: binary.into(),
            opencodex_home: opencodex_home.into(),
            temp_root: None,
            client_version: "0.0.0".to_string(),
            proxy: ProxyConfig::default(),
            host_env_override: None,
            delegation_opt_in: false,
            turn_timeout: Duration::from_secs(600),
            version_timeout: Duration::from_secs(10),
            cancel_grace: AGY_ACP_CANCEL_GRACE,
            kill_grace: Duration::from_secs(2),
            reap_timeout: Duration::from_secs(5),
            pool_limits: PoolLimits::default(),
        }
    }

    pub fn reap_options(&self) -> ReapOptions {
        ReapOptions {
            grace: self.kill_grace,
            timeout: self.reap_timeout,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TurnRequest {
    pub model: String,
    pub reasoning_effort: Option<String>,
    pub system_prompt: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub policy: PolicySignals,
    /// `Some(key)` enables owner-scoped reuse/resume; `None` isolates every turn cleanly.
    pub session_owner: Option<SessionOwnerKey>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnStopReason {
    EndTurn,
    MaxTokens,
    Refusal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CleanupStatus {
    /// Non-retained child and workspace were confirmed cleaned up.
    Clean,
    /// Live child and/or workspace were retained in the keyed session pool.
    RetainedInPool,
    /// Process-tree reap timed out; workspace was retained to avoid racing a live descendant.
    UnconfirmedReap,
    /// Process tree was confirmed gone, but workspace removal failed.
    WorkspaceRemovalFailed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnOutcome {
    pub session_id: String,
    pub stop_reason: TurnStopReason,
    pub text: String,
    pub thinking: String,
    pub events: Vec<TurnEvent>,
    pub usage: Option<AcpUsage>,
    pub permission_refusals: u64,
    pub rejected_requests: u64,
    pub reused_live_process: bool,
    pub resumed_cold_session: bool,
    pub suppressed_false_restart_notice: bool,
    pub child_pid: u32,
    pub workspace_dir: PathBuf,
    pub stderr_stats: StderrStats,
    pub cleanup_status: CleanupStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpError {
    PolicyRefusal(PolicyRefusal),
    InvalidRequest {
        status: u16,
        code: &'static str,
        message: &'static str,
    },
    Failure {
        status: u16,
        code: AcpFailureCode,
        message: String,
    },
    Cancelled {
        child_pid: Option<u32>,
    },
}

impl AcpError {
    pub fn status(&self) -> u16 {
        match self {
            Self::PolicyRefusal(r) => r.status,
            Self::InvalidRequest { status, .. } => *status,
            Self::Failure { status, .. } => *status,
            Self::Cancelled { .. } => 499,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::PolicyRefusal(r) => r.code,
            Self::InvalidRequest { code, .. } => code,
            Self::Failure { code, .. } => code.as_str(),
            Self::Cancelled { .. } => "agy_acp_cancelled",
        }
    }

    pub(crate) fn failure(code: AcpFailureCode, detail: Option<&str>) -> Self {
        let status = match code {
            AcpFailureCode::LoginRequired => 401,
            AcpFailureCode::Unavailable => 503,
            _ => 502,
        };
        let message = match detail {
            Some(d) => format!("{} ({d})", code.fixed_message()),
            None => code.fixed_message().to_string(),
        };
        Self::Failure {
            status,
            code,
            message,
        }
    }
}

impl fmt::Display for AcpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PolicyRefusal(r) => write!(f, "{} ({}): {}", r.status, r.code, r.message),
            Self::InvalidRequest {
                status,
                code,
                message,
            } => write!(f, "{status} ({code}): {message}"),
            Self::Failure {
                status,
                code,
                message,
            } => write!(f, "{status} ({}): {message}", code.as_str()),
            Self::Cancelled { .. } => f.write_str("Antigravity ACP turn cancelled"),
        }
    }
}

impl std::error::Error for AcpError {}
