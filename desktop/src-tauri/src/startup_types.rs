//! Shared value types and state-machine enums for [`crate::startup`].

use crate::{
    endpoint::ProxyEndpoint, first_run::StartAtLogin, sidecar::SidecarWatch, startup::PHASES,
};
use serde::Serialize;
use std::path::PathBuf;
use tauri::AppHandle;
use tokio::sync::oneshot;
use tokio::time::{Duration, Instant};

/// Max time a later run waits on an app-spawned child before starting a new one.
/// Covers hard-pinned port reclaim (60s) + prefer-retry (5s); past this, the child is wedged.
pub const CHILD_START_GRACE: Duration = Duration::from_secs(90);

/// Whether a run waits on an already-spawned child whose exit has not yet been reported.
pub fn waits_on_child(age: Option<Duration>) -> bool {
    age.is_some_and(|age| age < CHILD_START_GRACE)
}

/// Where the launch came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaunchOrigin {
    /// A person opened the app.
    User,
    /// The login item started it.
    Autostart,
}

/// Argument passed by login autostart registration to mark an autostart launch.
pub const AUTOSTART_FLAG: &str = "--autostart";

/// Why a startup run was started.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// App launch or manual retry; may prompt to take over an existing runtime.
    Launch,
    /// Supervisor recovery (`supervisor.rs`); never shows the window or a prompt.
    Recover,
}

impl LaunchOrigin {
    pub fn from_args(mut args: impl Iterator<Item = String>) -> Self {
        if args.any(|argument| argument == AUTOSTART_FLAG) {
            Self::Autostart
        } else {
            Self::User
        }
    }

    pub fn detect() -> Self {
        Self::from_args(std::env::args())
    }
}

/// One startup phase as sent to the bootstrap page.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhaseInfo {
    pub id: &'static str,
    pub label: &'static str,
    pub terminal: bool,
}

/// Phase list rendered by the bootstrap page, derived from [`PHASES`].
pub fn phase_list() -> Vec<PhaseInfo> {
    PHASES
        .iter()
        .map(|phase| PhaseInfo {
            id: phase.id(),
            label: phase.label(),
            terminal: phase.is_terminal(),
        })
        .collect()
}

/// Payload for the takeover consent panel.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentPrompt {
    pub endpoint: String,
    pub port: u16,
    pub home: String,
    pub owner: String,
    pub blocked: Option<String>,
    /// Version-skew warning or uncomparable-version notice shown alongside the takeover prompt.
    pub version_note: Option<String>,
}

/// Outcome of one-time process registration.
#[derive(Clone, Debug)]
pub struct Registration {
    pub login: StartAtLogin,
    /// Installation id minted once in the app's config directory.
    pub install_id: Option<String>,
}

/// Resolved endpoint and configuration home for the current run.
#[derive(Clone)]
pub(crate) struct Target {
    pub(crate) endpoint: ProxyEndpoint,
    pub(crate) home: PathBuf,
}

/// Shared immutable context threaded through a single startup run.
#[derive(Clone, Copy)]
pub(crate) struct RunCtx<'a> {
    pub(crate) app: &'a AppHandle,
    pub(crate) started: Instant,
    pub(crate) registration: &'a Registration,
    pub(crate) watch: &'a SidecarWatch,
}

/// Outcome of checking whether an update-stopped background service needs to be resumed.
pub(crate) enum ResumeOutcome {
    /// Nothing was recorded for this home.
    NotRequested,
    /// The service was started; wait for it instead of spawning.
    Started,
    /// The start failed; keep the marker and fail the run with this detail.
    Failed(String),
}

/// Takeover prompt decision state.
pub(crate) enum ConsentState {
    /// No prompt is active.
    Idle,
    /// Prompt is active; sender resolves with the user's decision.
    Pending(oneshot::Sender<bool>),
    /// Answer received; waiting for the run to consume the deadline extension.
    Answered,
}

/// Result of one atomic deadline-guard expiry check.
pub(crate) enum Expiry {
    /// Run is terminal or superseded; stop watching.
    Dead,
    /// A consent prompt is pending or being consumed; do not charge user wait time.
    Blocked,
    /// Not expired yet; wake at the current ceiling plus settle grace.
    Waiting(Instant),
    /// Expired and terminal failure was published in the same critical section.
    Fired(Box<crate::startup::Progress>),
}
