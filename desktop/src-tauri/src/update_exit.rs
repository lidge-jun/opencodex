//! The bounded recovery used when a Windows Desktop update cannot drain its own child.
//!
//! The normal updater path remains fail-closed: a stop summary must prove the runtime is down
//! before the installer starts. Windows also has one app-owned recovery available. The sidecar is
//! a direct Rust child, so Tauri's shell-plugin exit cleanup does not own it. After a failed stop,
//! the app may terminate that recorded child tree, wait for the child-exit event, and run the
//! bundled stop again. The installer still sees only a clean second stop and service result.

use crate::exit::DrainVerdict;
#[cfg(target_os = "windows")]
use crate::runtime_stop;
use crate::update_exit_decision::{should_force_terminate, DrainObservation};
use crate::AppState;
use tauri::{AppHandle, Manager};
use tokio::time::Instant;
#[cfg(target_os = "windows")]
use tokio::time::{sleep, Duration};

pub fn observation(verdict: DrainVerdict) -> DrainObservation {
    match verdict {
        DrainVerdict::Drained => DrainObservation::Stopped,
        DrainVerdict::Failed(_) => DrainObservation::StopFailed,
        DrainVerdict::OwnershipUnknown => DrainObservation::OwnershipUnknown,
    }
}

/// Retry a failed Windows drain after terminating only the app-owned runtime tree.
///
/// The second bundled stop is mandatory. It performs the same receipt-backed cleanup and proves
/// the endpoint/service state after termination; a successful `taskkill` alone never authorizes an
/// installer. Non-Windows builds and unknown ownership retain the original fail-closed verdict.
pub async fn recover_failed_drain(
    app: &AppHandle,
    verdict: DrainVerdict,
    deadline: Instant,
) -> DrainVerdict {
    let app_child_owned = app
        .try_state::<AppState>()
        .and_then(|state| state.child_pid())
        .is_some();
    if !should_force_terminate(
        cfg!(target_os = "windows"),
        observation(verdict),
        app_child_owned,
    ) {
        return verdict;
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, deadline);
        verdict
    }

    #[cfg(target_os = "windows")]
    {
        crate::logging::log_once(
            "retrying the update drain after app-owned runtime termination",
            "the graceful stop did not complete; terminating the recorded Desktop runtime tree before rechecking the stop",
        );
        let Some(state) = app.try_state::<AppState>() else {
            return verdict;
        };
        let Some((proxy, pid)) = state.proxy().zip(state.child_pid()) else {
            return verdict;
        };
        let Ok(identity) = proxy.identify().await else {
            crate::logging::log_once(
                "the app-owned runtime changed before update termination",
                "the update remained blocked because the recorded runtime could not be reidentified",
            );
            return verdict;
        };
        if identity.pid != pid {
            crate::logging::log_once(
                "the app-owned runtime changed before update termination",
                "the update remained blocked because a different process answered the runtime endpoint",
            );
            return verdict;
        }
        let watch = state.watch.clone();
        if let Err(reason) = state.terminate_owned_runtime_tree() {
            crate::logging::log_once(
                "the app-owned runtime tree could not be terminated for the update",
                &reason,
            );
            return verdict;
        }
        while watch.exit().is_none() && Instant::now() < deadline {
            sleep(Duration::from_millis(50)).await;
        }
        if watch.exit().is_none() {
            crate::logging::log_once(
                "the terminated runtime did not report its exit",
                "the update remained blocked because the app-owned runtime exit could not be confirmed",
            );
            return verdict;
        }

        let result = runtime_stop::run(app, deadline).await;
        if result.is_stopped() {
            DrainVerdict::Drained
        } else {
            crate::logging::log_once(
                "the bundled stop did not complete after app-owned runtime termination",
                &result.describe(),
            );
            DrainVerdict::Failed(result.failure_category().unwrap_or_default())
        }
    }
}
