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
#[derive(Debug, Clone)]
pub struct AcpClientConfig {
    pub binary: PathBuf,
    pub capture_mcp_binary: Option<PathBuf>,
    pub opencodex_home: PathBuf,
    pub temp_root: Option<PathBuf>,
    pub client_version: String,
    pub proxy: ProxyConfig,
    /// Optional host env override so tests can inject denied vars without mutating global env.
    pub host_env_override: Option<BTreeMap<String, String>>,
    /// Opt out of delegated turns: `true` admits only local, interactive, user-directed turns.
    /// Defaults to `false`. `OCX_AGY_ACP_DELEGATION=0` also turns the restriction on when the
    /// runtime is created. Requests cannot set it.
    pub restrict_to_local_interactive: bool,
    pub turn_timeout: Duration,
    pub version_timeout: Duration,
    pub cancel_grace: Duration,
    pub kill_grace: Duration,
    pub reap_timeout: Duration,
    pub pool_limits: PoolLimits,
    pub model_context_windows: BTreeMap<String, usize>,
}

impl AcpClientConfig {
    pub fn new(binary: impl Into<PathBuf>, opencodex_home: impl Into<PathBuf>) -> Self {
        Self {
            binary: binary.into(),
            capture_mcp_binary: None,
            opencodex_home: opencodex_home.into(),
            temp_root: None,
            client_version: "0.0.0".to_string(),
            proxy: ProxyConfig::default(),
            host_env_override: None,
            restrict_to_local_interactive: false,
            turn_timeout: Duration::from_secs(600),
            version_timeout: Duration::from_secs(10),
            cancel_grace: AGY_ACP_CANCEL_GRACE,
            kill_grace: Duration::from_secs(2),
            reap_timeout: Duration::from_secs(5),
            pool_limits: PoolLimits::default(),
            model_context_windows: BTreeMap::new(),
        }
    }

    pub(crate) fn context_window(&self, model: &str) -> Option<usize> {
        self.model_context_windows
            .get(model)
            .copied()
            .or_else(|| match model {
                "gemini-3.8-flash"
                | "gemini-4-neon"
                | "gemini-4-carbon"
                | "gemini-4-argon"
                | "gemini-4-hydrogen"
                | "gemini-helium"
                | "gemini-3.7-flash"
                | "gemini-pro-orchestrator-neon"
                | "gemini-pro-orchestrator"
                | "gemini-pro-orchestrator-argon" => Some(1_048_576),
                "claude-opus-5-5" | "claude-sonnet-5-5" => Some(1_000_000),
                id if id.ends_with("[1m]") => Some(1_000_000),
                _ => None,
            })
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
    ToolUse,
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
        replay_unsafe: bool,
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

    pub(crate) fn after_output(mut self, produced: bool) -> Self {
        if let Self::Failure { replay_unsafe, .. } = &mut self {
            *replay_unsafe |= produced;
        }
        self
    }

    pub(crate) fn failure(code: AcpFailureCode, detail: Option<&str>) -> Self {
        let status = match code {
            AcpFailureCode::LoginRequired => 401,
            AcpFailureCode::QuotaExhausted => 429,
            AcpFailureCode::Overloaded | AcpFailureCode::Unavailable => 503,
            _ => 502,
        };
        let message = match detail {
            Some(d) => format!("{} ({d})", code.fixed_message()),
            None => code.fixed_message().to_string(),
        };
        Self::Failure {
            replay_unsafe: false,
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
                ..
            } => write!(f, "{status} ({}): {message}", code.as_str()),
            Self::Cancelled { .. } => f.write_str("Antigravity ACP turn cancelled"),
        }
    }
}

impl std::error::Error for AcpError {}
