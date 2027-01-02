//! Host lifecycle state machine, shutdown budgets, and canonical U-09c exit codes.
//!
//! Matches `src/update/stop-contract.mjs`, `src/lib/shutdown-budget.ts`,
//! `src/lib/system-restart-contract.ts`, `src/update/service-home-policy.mjs`,
//! `src/service/windows-wrapper-exit.ts`, and `src/lib/handled-signal-exit.ts`.

use std::process::ExitCode;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

use crate::config::HostConfig;

// Canonical exit codes matching TypeScript U-09c / stop-contract.mjs.
pub const EXIT_OK: u8 = 0;
pub const EXIT_ERROR: u8 = 1;
pub const EXIT_CLI_USAGE: u8 = 2;
pub const EXIT_CAPABILITY_MISSING: u8 = 4;
pub const EXIT_WINDOWS_WRAPPER_STAY_OUT: u8 = 42;
pub const EXIT_EX_USAGE: u8 = 64;
pub const EXIT_DESKTOP_RESTART: u8 = 75;
pub const EXIT_UPDATE_PACKAGE_ONLY: u8 = 75;
pub const EXIT_STOP_HISTORY_INCOMPLETE: u8 = 79;
pub const EXIT_STOP_HISTORY_DEFERRED: u8 = 80;
pub const EXIT_STOP_TEARDOWN_HANDED_OVER: u8 = 81;
pub const EXIT_CODEX_SHIM_REENTRY: u8 = 126;
pub const EXIT_SECOND_SIGNAL_FORCE: u8 = 130;

// Shutdown budget constants matching `src/cli/index.ts`, `src/lib/process-control.ts`,
// `src/service/windows-stop-budget.ts`, and `src/lib/shutdown-budget.ts`.
pub const DEFAULT_SHUTDOWN_TIMEOUT_MS: u64 = 5_000;
pub const PROXY_STOP_EXIT_GRACE_MS: u64 = 3_000;
pub const OPTIONAL_SHUTDOWN_GRACE_MS: u64 = PROXY_STOP_EXIT_GRACE_MS - 1_000;

/// Strict lifecycle phase sequence for `ocx-host`:
/// `Starting -> LeaseHeld -> StateChecked -> Bound -> Ready -> Draining -> Flushing -> Stopped`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum LifecyclePhase {
    Starting = 0,
    LeaseHeld = 1,
    StateChecked = 2,
    Bound = 3,
    Ready = 4,
    Draining = 5,
    Flushing = 6,
    Stopped = 7,
}

impl LifecyclePhase {
    pub fn from_u8(raw: u8) -> Self {
        match raw {
            0 => Self::Starting,
            1 => Self::LeaseHeld,
            2 => Self::StateChecked,
            3 => Self::Bound,
            4 => Self::Ready,
            5 => Self::Draining,
            6 => Self::Flushing,
            _ => Self::Stopped,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::LeaseHeld => "lease_held",
            Self::StateChecked => "state_checked",
            Self::Bound => "bound",
            Self::Ready => "ready",
            Self::Draining => "draining",
            Self::Flushing => "flushing",
            Self::Stopped => "stopped",
        }
    }

    /// Valid transitions: strict forward progression along the startup/shutdown pipeline,
    /// plus abort-to-`Flushing`/`Stopped` when startup fails before `Ready`.
    pub fn can_transition_to(self, next: Self) -> bool {
        matches!(
            (self, next),
            (Self::Starting, Self::LeaseHeld)
                | (Self::LeaseHeld, Self::StateChecked)
                | (Self::StateChecked, Self::Bound)
                | (Self::Bound, Self::Ready)
                | (Self::Ready, Self::Draining)
                | (Self::Draining, Self::Flushing)
                | (Self::Flushing, Self::Stopped)
                // Early shutdown/abort before Ready can enter Draining, Flushing, or Stopped.
                | (
                    Self::Starting | Self::LeaseHeld | Self::StateChecked | Self::Bound,
                    Self::Draining | Self::Flushing | Self::Stopped
                )
        )
    }
}

/// Atomic lifecycle tracker that enforces valid state-machine transitions.
pub struct LifecycleState {
    phase: AtomicU8,
}

impl Default for LifecycleState {
    fn default() -> Self {
        Self::new()
    }
}

impl LifecycleState {
    pub fn new() -> Self {
        Self {
            phase: AtomicU8::new(LifecyclePhase::Starting as u8),
        }
    }

    pub fn phase(&self) -> LifecyclePhase {
        LifecyclePhase::from_u8(self.phase.load(Ordering::Acquire))
    }

    /// Transition to `next` if valid; returns `Err(current)` if the transition violates the graph.
    pub fn transition(&self, next: LifecyclePhase) -> Result<LifecyclePhase, LifecyclePhase> {
        loop {
            let cur = self.phase();
            if cur == next {
                return Ok(cur);
            }
            if !cur.can_transition_to(next) {
                return Err(cur);
            }
            if self
                .phase
                .compare_exchange_weak(cur as u8, next as u8, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return Ok(cur);
            }
        }
    }

    pub fn is_ready(&self) -> bool {
        self.phase() == LifecyclePhase::Ready
    }

    pub fn is_draining(&self) -> bool {
        matches!(
            self.phase(),
            LifecyclePhase::Draining | LifecyclePhase::Flushing | LifecyclePhase::Stopped
        )
    }
}

/// Shutdown time budget derived from `config.shutdownTimeoutMs` (default 5s) + TS stop grace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShutdownBudget {
    pub drain_timeout: Duration,
    pub exit_grace: Duration,
    pub flush_timeout: Duration,
    pub conn_close_timeout: Duration,
}

impl ShutdownBudget {
    pub fn from_config(config: &HostConfig) -> Self {
        Self::from_shutdown_timeout_ms(config.shutdown_timeout_ms)
    }

    pub fn from_shutdown_timeout_ms(shutdown_timeout_ms: Option<u64>) -> Self {
        let drain_ms = shutdown_timeout_ms.unwrap_or(DEFAULT_SHUTDOWN_TIMEOUT_MS);
        let exit_grace = Duration::from_millis(PROXY_STOP_EXIT_GRACE_MS);
        // Reserve 1s of the 3s exit grace for listener close + runtime-port/lease teardown,
        // matching `OPTIONAL_SHUTDOWN_GRACE_MS = PROXY_STOP_EXIT_GRACE_MS - 1_000`.
        let flush_timeout = Duration::from_millis(OPTIONAL_SHUTDOWN_GRACE_MS);
        let conn_close_timeout = Duration::from_millis(500);
        Self {
            drain_timeout: Duration::from_millis(drain_ms),
            exit_grace,
            flush_timeout,
            conn_close_timeout,
        }
    }

    pub fn total_stop_budget(&self) -> Duration {
        self.drain_timeout.saturating_add(self.exit_grace)
    }
}

/// Termination signal received by `main`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownSignal {
    SigInt,
    SigTerm,
    SigHup,
}

impl ShutdownSignal {
    pub fn posix_number(self) -> u8 {
        match self {
            Self::SigHup => 1,
            Self::SigInt => 2,
            Self::SigTerm => 15,
        }
    }
}

/// Matches `handledSignalExitCode` in `src/lib/handled-signal-exit.ts`:
/// 0 everywhere except macOS launchd-managed services (`OCX_SERVICE_MANAGED=1`),
/// which exit `128 + signal`.
pub fn handled_signal_exit_code(
    signal: ShutdownSignal,
    service_managed: bool,
    is_darwin: bool,
) -> ExitCode {
    if !is_darwin || !service_managed {
        return ExitCode::from(EXIT_OK);
    }
    ExitCode::from(128u8.saturating_add(signal.posix_number()))
}

#[cfg(test)]
mod tests {
    use super::{
        DEFAULT_SHUTDOWN_TIMEOUT_MS, LifecyclePhase, LifecycleState, OPTIONAL_SHUTDOWN_GRACE_MS,
        PROXY_STOP_EXIT_GRACE_MS, ShutdownBudget, ShutdownSignal, handled_signal_exit_code,
    };
    use std::process::ExitCode;
    use std::time::Duration;

    #[test]
    fn enforces_ordered_lifecycle_transitions() {
        let state = LifecycleState::new();
        assert_eq!(state.phase(), LifecyclePhase::Starting);
        assert!(!state.is_ready());
        assert!(!state.is_draining());

        // Cannot jump straight to Ready from Starting.
        assert_eq!(
            state.transition(LifecyclePhase::Ready),
            Err(LifecyclePhase::Starting)
        );
        assert!(state.transition(LifecyclePhase::LeaseHeld).is_ok());
        assert!(state.transition(LifecyclePhase::StateChecked).is_ok());
        assert!(state.transition(LifecyclePhase::Bound).is_ok());
        assert!(!state.is_ready());
        assert!(state.transition(LifecyclePhase::Ready).is_ok());
        assert!(state.is_ready());
        assert!(state.transition(LifecyclePhase::Draining).is_ok());
        assert!(!state.is_ready());
        assert!(state.is_draining());
        assert!(state.transition(LifecyclePhase::Flushing).is_ok());
        assert!(state.transition(LifecyclePhase::Stopped).is_ok());
        // Cannot resume from Stopped.
        assert_eq!(
            state.transition(LifecyclePhase::Ready),
            Err(LifecyclePhase::Stopped)
        );
    }

    #[test]
    fn shutdown_budget_matches_ts_defaults() {
        let budget = ShutdownBudget::from_shutdown_timeout_ms(None);
        assert_eq!(
            budget.drain_timeout,
            Duration::from_millis(DEFAULT_SHUTDOWN_TIMEOUT_MS)
        );
        assert_eq!(
            budget.exit_grace,
            Duration::from_millis(PROXY_STOP_EXIT_GRACE_MS)
        );
        assert_eq!(
            budget.flush_timeout,
            Duration::from_millis(OPTIONAL_SHUTDOWN_GRACE_MS)
        );
        assert_eq!(budget.total_stop_budget(), Duration::from_secs(8));

        let custom = ShutdownBudget::from_shutdown_timeout_ms(Some(1200));
        assert_eq!(custom.drain_timeout, Duration::from_millis(1200));
        assert_eq!(custom.total_stop_budget(), Duration::from_millis(4200));
    }

    #[test]
    fn handled_signal_exit_code_matches_ts() {
        assert_eq!(
            handled_signal_exit_code(ShutdownSignal::SigTerm, false, false),
            ExitCode::from(0)
        );
        assert_eq!(
            handled_signal_exit_code(ShutdownSignal::SigTerm, true, false),
            ExitCode::from(0)
        );
        assert_eq!(
            handled_signal_exit_code(ShutdownSignal::SigTerm, false, true),
            ExitCode::from(0)
        );
        assert_eq!(
            handled_signal_exit_code(ShutdownSignal::SigTerm, true, true),
            ExitCode::from(143)
        );
        assert_eq!(
            handled_signal_exit_code(ShutdownSignal::SigInt, true, true),
            ExitCode::from(130)
        );
    }
}
