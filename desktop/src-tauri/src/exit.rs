//! Who is allowed to end the process, and what has to happen first.
//!
//! Three gestures arrive looking like an exit: closing the window, the platform's own quit gesture
//! (Cmd+Q on macOS, Alt+F4 on Windows, the window manager's close on Linux), and the tray's Quit
//! item. Only the last one means "end the runtime". Until this module existed the shell had no
//! `ExitRequested` handler, so the quit gesture went straight to `RunEvent::Exit`, which called
//! `CommandChild::kill()` — a SIGKILL on Unix — on a keystroke the user reads as "hide".
//!
//! Tauri separates a user gesture from a programmatic exit: `RunEvent::ExitRequested` carries
//! `code: None` for the gesture and `Some(_)` for `AppHandle::exit` or `AppHandle::restart`. What
//! it cannot tell apart is the tray's Quit from an update's restart, and those end differently.
//! [`ExitReason`] records which one asked. macOS needs one more thing on top, because its menu Quit
//! never raises the event at all; see [`crate::menu`].
//!
//! Everything that stops the runtime funnels through one phase here — the tray's Quit, the tray's
//! Stop, an update, and a window close on a session with no tray. Two of them running at once is
//! two stops racing over one child, so a second one waits rather than starting its own.
//!
//! A drain that does not complete is **not** recorded as a drain. A quit may still proceed on one,
//! because refusing to close is the worse answer and a standing runtime is recoverable. A restart
//! may not: coming back onto a runtime that was never stopped puts the user on the old version
//! while they believe they are on the new one.

use crate::{
    proxy::ProxyClient, runtime_stop, sidecar, tray_availability::TrayAvailability, update_drain,
    window, AppState,
};
use std::sync::{Mutex, MutexGuard, PoisonError};
use tauri::{AppHandle, ExitRequestApi, Manager};
use tokio::time::Instant;

/// Why the process has been asked to end.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitReason {
    /// The tray's Quit item, or a window close on a session with no tray to hide into.
    UserQuit,
    /// An installed update restarting the app. It drains exactly as a quit does and then comes
    /// back, which is why it is a coordinated restart rather than an exception to the quit rule.
    CoordinatedRestart,
}

/// How far the one drain sequence has got.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitPhase {
    /// Nothing is in flight.
    Idle,
    /// A runtime is being started. An exit arriving now is held until the child exists and is
    /// recorded, because the alternative is a process nobody owns and nobody will stop.
    Spawning,
    /// The runtime is being stopped without ending the app: the tray's Stop.
    Stopping,
    /// The drain that ends the app is running.
    Draining,
    /// The runtime this app owned is confirmed stopped, or was never ours to stop.
    Drained,
    /// The stop was refused, or the runtime still answered after the deadline.
    DrainFailed,
    /// Who owns the runtime could not be established, so nothing was stopped and nothing may be
    /// replaced on the assumption that it was.
    OwnershipUnknown,
}

/// What the event loop should do with an exit request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitDecision {
    /// Nothing asked the app to end and there is a tray to come back from: hide instead.
    Hide,
    /// Hold the exit and drain for this reason; the exit is requested again when the drain reports.
    Drain(ExitReason),
    /// Something else is already draining. Hold the exit and let that one finish.
    Wait,
    /// The drain has reported success. Let the process end.
    Proceed,
    /// The drain did not complete, and this reason is one that may not proceed on that.
    Refuse,
}

/// What a drain established.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrainVerdict {
    /// The runtime this app owned is gone, or there was never one of ours to stop.
    Drained,
    /// The stop was refused, or the endpoint still answered; carries its bounded UI category.
    Failed(runtime_stop::StopFailureCategory),
    /// The process answering could not be identified, so nothing was stopped.
    OwnershipUnknown,
}

/// Whether an update may start replacing files.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RestartReadiness {
    /// The runtime is confirmed stopped. The install may proceed.
    Ready,
    /// The drain did not complete, so the install must not start.
    DrainFailed(runtime_stop::StopFailureCategory),
    /// The runtime drained, but the service check, resume record or stop failed.
    ServicePreparationFailed,
    /// Who owns the runtime could not be established.
    OwnershipUnknown,
    /// Something else is already ending or stopping the runtime.
    Busy,
}

impl RestartReadiness {
    fn after_drain(drained: DrainVerdict, verdict: DrainVerdict) -> Self {
        match (drained, verdict) {
            (DrainVerdict::Drained, DrainVerdict::Drained) => Self::Ready,
            (DrainVerdict::Drained, DrainVerdict::Failed(_)) => Self::ServicePreparationFailed,
            (DrainVerdict::OwnershipUnknown, _) | (_, DrainVerdict::OwnershipUnknown) => {
                Self::OwnershipUnknown
            }
            (DrainVerdict::Failed(category), _) => Self::DrainFailed(category),
        }
    }

    pub fn describe(self) -> &'static str {
        match self {
            Self::Ready => "the runtime is stopped",
            Self::DrainFailed(category) => category.describe(),
            Self::ServicePreparationFailed => "background service preparation failed",
            Self::OwnershipUnknown => "the running proxy could not be identified",
            Self::Busy => "the app is already stopping its runtime",
        }
    }

    /// The one step the app itself offers after this outcome, for the update page.
    ///
    /// Only a drain that did not complete has one, and only where the tray exists. The install
    /// hands the runtime back to the supervisor, which brings the old version back shortly, so a
    /// plain retry meets the same runtime (#9674). The tray's Stop clears the wish for a runtime and
    /// keeps it cleared through a failed update, so the next install finds the runtime gone and goes
    /// on to the service and the installer. An install that lands while that Stop is still running
    /// is refused as busy rather than deferred ([`ExitCoordinator::claim_restart_drain`]). The other
    /// outcomes, and a session without a tray, have no step the app can name.
    pub fn recovery(self, tray_available: bool) -> Option<&'static str> {
        match self {
            Self::DrainFailed(_) if tray_available => {
                Some("Choose Stop proxy in the tray menu, then select Install update again.")
            }
            Self::DrainFailed(_)
            | Self::Ready
            | Self::ServicePreparationFailed
            | Self::OwnershipUnknown
            | Self::Busy => None,
        }
    }
}

/// Decide what an exit request means.
///
/// `reason` is what the app itself asked for and is `None` for a bare user gesture.
/// `hides_to_tray` is D6: on a session with no usable tray there is nowhere to hide, so a close is
/// a quit and takes the same graceful drain rather than leaving a running process unreachable.
pub fn decide(phase: ExitPhase, reason: Option<ExitReason>, hides_to_tray: bool) -> ExitDecision {
    match phase {
        ExitPhase::Spawning | ExitPhase::Stopping | ExitPhase::Draining => ExitDecision::Wait,
        ExitPhase::Drained => ExitDecision::Proceed,
        // A quit that could not drain still closes the app: refusing to close is the worse answer
        // and the runtime is recoverable. A restart is a different judgement — it would come back
        // attached to a runtime that was never stopped, under a user who believes they upgraded.
        ExitPhase::DrainFailed | ExitPhase::OwnershipUnknown => match reason {
            Some(ExitReason::CoordinatedRestart) => ExitDecision::Refuse,
            _ => ExitDecision::Proceed,
        },
        ExitPhase::Idle => match reason {
            Some(reason) => ExitDecision::Drain(reason),
            None if hides_to_tray => ExitDecision::Hide,
            None => ExitDecision::Drain(ExitReason::UserQuit),
        },
    }
}

/// What the runtime supervisor needs to know before it brings a runtime back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Supervision {
    pub phase: ExitPhase,
    /// Whether the app still wants a runtime. True from launch; the tray's Stop, a quit's drain and
    /// an update's drain clear it before the runtime's exit can arrive, so the supervisor never
    /// undoes any of them.
    pub wanted: bool,
    /// Something has claimed the app's ending: a quit or a restart.
    pub reason_set: bool,
}

/// State restored when an update's coordinated restart is abandoned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AbortedRestart {
    pub phase: ExitPhase,
    /// Whether the person wanted a runtime before the drain or requested one while it ran.
    pub runtime_was_wanted: bool,
}

impl Supervision {
    /// Nothing is in flight, nobody asked for the runtime to stop, and the app is not ending.
    pub fn allowed(self) -> bool {
        self.phase == ExitPhase::Idle && self.wanted && !self.reason_set
    }
}

struct Inner {
    phase: ExitPhase,
    reason: Option<ExitReason>,
    hides_to_tray: bool,
    /// An exit that arrived while a runtime was being started or stopped, and still has to happen.
    deferred: bool,
    /// See [`Supervision::wanted`]. Sticky: finishing a stop does not restore it.
    wanted: bool,
    /// The intent an update temporarily replaced with `wanted=false`; consumed if it aborts.
    restart_wanted: Option<bool>,
}

fn remember_restart_intent(inner: &mut Inner, reason: ExitReason, prior_wanted: bool) {
    if reason == ExitReason::CoordinatedRestart {
        inner.restart_wanted.get_or_insert(prior_wanted);
    }
}

/// The exit sequence's state, managed by the app.
pub struct ExitCoordinator {
    inner: Mutex<Inner>,
}

impl ExitCoordinator {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                phase: ExitPhase::Idle,
                reason: None,
                // Until the probe answers, assume only what the platform guarantees. Assuming a
                // tray that turns out not to exist is the exact failure D6 is about.
                hides_to_tray: TrayAvailability::assumed().hides_to_tray(),
                deferred: false,
                wanted: true,
                restart_wanted: None,
            }),
        }
    }

    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Record the session's tray verdict once the probe has answered and an icon exists.
    pub fn set_tray(&self, tray: TrayAvailability) {
        self.inner().hides_to_tray = tray.hides_to_tray();
    }

    pub fn decision(&self) -> ExitDecision {
        let inner = self.inner();
        decide(inner.phase, inner.reason, inner.hides_to_tray)
    }

    /// Record why the app is ending, without starting anything. The first reason wins.
    pub fn claim(&self, reason: ExitReason) {
        let mut inner = self.inner();
        inner.reason.get_or_insert(reason);
    }

    /// Take ownership of the drain, and with it the reason the app is ending.
    ///
    /// Claiming the reason and moving out of `Idle` is one step on purpose. Split apart, a Quit
    /// that claimed first could still be overtaken by an update that started the drain, and the app
    /// would restart under a user who asked it to stop. `fallback` is only used when nothing has
    /// claimed a reason yet.
    ///
    /// While a runtime is being started or stopped the answer is "not yet": the reason is recorded
    /// and the drain is handed to whichever of [`ExitCoordinator::finish_spawn`] or
    /// [`ExitCoordinator::finish_stop`] is holding the phase.
    pub fn claim_drain(&self, fallback: ExitReason) -> Option<ExitReason> {
        self.claim_drain_with(fallback, true)
    }

    /// An update's claim on the drain.
    ///
    /// Unlike [`ExitCoordinator::claim_drain`] it never waits behind a runtime that is being
    /// started or stopped. The update awaits its own drain and reports busy when it gets none, so a
    /// restart recorded for later would be run by `finish_spawn` or `finish_stop` as a bare
    /// `app.restart()` that installs nothing (#9674). It records nothing in that case, and the
    /// update can be retried once the start or stop is done.
    pub fn claim_restart_drain(&self) -> Option<ExitReason> {
        self.claim_drain_with(ExitReason::CoordinatedRestart, false)
    }

    fn claim_drain_with(&self, fallback: ExitReason, wait_for_runtime: bool) -> Option<ExitReason> {
        let mut inner = self.inner();
        if !wait_for_runtime && matches!(inner.phase, ExitPhase::Spawning | ExitPhase::Stopping) {
            return None;
        }
        let prior_wanted = inner.wanted;
        // A quit or an update is on its way, whoever ends up running the drain: the runtime it
        // stops is not one to bring back.
        inner.wanted = false;
        match inner.phase {
            ExitPhase::Idle => {
                let reason = *inner.reason.get_or_insert(fallback);
                remember_restart_intent(&mut inner, reason, prior_wanted);
                inner.phase = ExitPhase::Draining;
                Some(reason)
            }
            ExitPhase::Spawning | ExitPhase::Stopping => {
                let reason = *inner.reason.get_or_insert(fallback);
                remember_restart_intent(&mut inner, reason, prior_wanted);
                inner.deferred = true;
                None
            }
            // A failed drain is a terminal failure, not work in flight, and retrying it is the
            // recovery: the update stayed pending, so the next attempt runs the stop again. Without
            // this the first refusal would be permanent until the app was restarted by hand — which
            // is the one thing a user with a runtime that would not stop cannot easily do.
            ExitPhase::DrainFailed | ExitPhase::OwnershipUnknown => {
                let reason = *inner.reason.get_or_insert(fallback);
                remember_restart_intent(&mut inner, reason, prior_wanted);
                inner.phase = ExitPhase::Draining;
                Some(reason)
            }
            ExitPhase::Draining | ExitPhase::Drained => None,
        }
    }

    /// Record what the drain established. A failure is not a drain.
    pub fn finish_drain(&self, verdict: DrainVerdict) {
        self.inner().phase = match verdict {
            DrainVerdict::Drained => ExitPhase::Drained,
            DrainVerdict::Failed(_) => ExitPhase::DrainFailed,
            DrainVerdict::OwnershipUnknown => ExitPhase::OwnershipUnknown,
        };
    }

    /// Give a coordinated restart that is not going to happen back to a running app.
    ///
    /// An update drains before it installs. When the install then fails, or the drain itself did,
    /// the drain's phase used to be the end of the road: `Drained` is terminal, so no runtime could
    /// be started again and a bare window close quit the app. This returns the app to `Idle` with
    /// no claimed reason and restores the runtime intent the update temporarily suppressed. A
    /// retry requested while the drain was in flight wins too: aborting an older update must not
    /// overwrite newer user intent. It touches nothing unless an update's restart holds the phase:
    /// a quit is never aborted, and a
    /// drain still running belongs to whoever runs it. Returns the phase and restored intent.
    pub fn abort_restart(&self) -> Option<AbortedRestart> {
        let mut inner = self.inner();
        let left = inner.phase;
        let restart = inner.reason == Some(ExitReason::CoordinatedRestart);
        let settled = matches!(
            left,
            ExitPhase::Drained | ExitPhase::DrainFailed | ExitPhase::OwnershipUnknown
        );
        if !restart || !settled {
            return None;
        }
        inner.phase = ExitPhase::Idle;
        inner.reason = None;
        inner.deferred = false;
        // `resume` can arrive after the update captured its original intent. Preserve that newer
        // request as well as the older snapshot; otherwise the abort races the startup retry and
        // can leave a runtime stopped even though the person just asked for it.
        let runtime_was_wanted = inner.wanted || inner.restart_wanted.take().unwrap_or(false);
        inner.wanted = runtime_was_wanted;
        Some(AbortedRestart {
            phase: left,
            runtime_was_wanted,
        })
    }

    /// What the runtime supervisor reads before it acts.
    pub fn supervision(&self) -> Supervision {
        let inner = self.inner();
        Supervision {
            phase: inner.phase,
            wanted: inner.wanted,
            reason_set: inner.reason.is_some(),
        }
    }

    pub fn supervision_allowed(&self) -> bool {
        self.supervision().allowed()
    }

    /// A person asked for a runtime again (the startup page's retry).
    pub fn resume(&self) {
        let mut inner = self.inner();
        inner.wanted = true;
        // A pending update snapshot must learn about the request too. A retried install that finds
        // the drain already settled clears `wanted` again without replacing the snapshot, so a
        // retry recorded only in `wanted` would be lost when that install fails and aborts.
        if let Some(snapshot) = inner.restart_wanted.as_mut() {
            *snapshot = true;
        }
    }

    /// Reserve the right to start a runtime. False once something else owns the phase.
    ///
    /// The reservation exists instead of holding the lock across the spawn. Holding it would make
    /// the main thread's exit handler wait on process creation, so a wedged spawn would be a Quit
    /// that never responds. An exit arriving in between is deferred rather than lost — which is the
    /// thing that must not happen, because a quit that reads "we own nothing" leaves the child it
    /// just missed running forever.
    pub fn begin_spawn(&self) -> bool {
        self.begin(ExitPhase::Spawning)
    }

    /// Release the spawn reservation, handing back a reason that arrived meanwhile.
    pub fn finish_spawn(&self) -> Option<ExitReason> {
        self.finish(ExitPhase::Spawning)
    }

    /// Reserve the runtime for a stop that does not end the app.
    ///
    /// A stop that takes the phase also stops the app wanting a runtime, in the same step, so the
    /// runtime's exit can never reach the supervisor first. One that cannot take it stops nothing
    /// and changes nothing: the runtime it would have stopped stays supervised.
    pub fn begin_stop(&self) -> bool {
        let mut inner = self.inner();
        if inner.phase != ExitPhase::Idle {
            return false;
        }
        inner.phase = ExitPhase::Stopping;
        inner.wanted = false;
        true
    }

    /// Release the stop, handing back a reason that arrived meanwhile.
    pub fn finish_stop(&self) -> Option<ExitReason> {
        self.finish(ExitPhase::Stopping)
    }

    fn begin(&self, phase: ExitPhase) -> bool {
        let mut inner = self.inner();
        if inner.phase != ExitPhase::Idle {
            return false;
        }
        inner.phase = phase;
        true
    }

    fn finish(&self, phase: ExitPhase) -> Option<ExitReason> {
        let mut inner = self.inner();
        if inner.phase != phase {
            return None;
        }
        if inner.deferred {
            let reason = *inner.reason.get_or_insert(ExitReason::UserQuit);
            inner.phase = ExitPhase::Draining;
            inner.deferred = false;
            return Some(reason);
        }
        inner.phase = ExitPhase::Idle;
        None
    }

    #[cfg(test)]
    fn phase(&self) -> ExitPhase {
        self.inner().phase
    }

    pub fn hides_to_tray(&self) -> bool {
        self.inner().hides_to_tray
    }
}

impl Default for ExitCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

/// The platform's quit gesture, and what closing the window means.
///
/// It is not a request to end. D2 makes it mean the same thing on all three platforms: hide where
/// there is a tray to come back from, and a graceful quit where there is not. Closing the window
/// arrives here too: one decision point, so the two gestures cannot drift apart.
pub fn gesture(app: &AppHandle) {
    let Some(coordinator) = app.try_state::<ExitCoordinator>() else {
        return;
    };
    match coordinator.decision() {
        ExitDecision::Hide => hide_windows(app),
        ExitDecision::Drain(reason) => start_drain(app, reason),
        ExitDecision::Wait | ExitDecision::Proceed | ExitDecision::Refuse => {}
    }
}

/// Ask the app to end for a stated reason. This is the only way the shell ends itself.
pub fn request(app: &AppHandle, reason: ExitReason) {
    if let Some(coordinator) = app.try_state::<ExitCoordinator>() {
        coordinator.claim(reason);
    }
    app.exit(0);
}

/// Stop the runtime without ending the app: the tray's Stop item.
///
/// It takes the same phase the quit path takes, so pressing Stop twice, or Stop and then Quit, or
/// Stop during an update, is one execution rather than two racing over one child. Unlike a quit it
/// returns the coordinator to idle, because the app is still running and may start a runtime again.
pub fn request_stop(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(claimed) = app
            .try_state::<ExitCoordinator>()
            .map(|coordinator| coordinator.begin_stop())
        else {
            return;
        };
        if !claimed {
            return;
        }
        let verdict = drain_current(&app, false).await;
        if verdict == DrainVerdict::Drained {
            if let Some(state) = app.try_state::<AppState>() {
                state.release();
            }
            crate::tray::set_owned(&app, false);
        } else {
            crate::logging::log_once("the runtime could not be stopped", verdict.describe());
        }
        let deferred = app
            .try_state::<ExitCoordinator>()
            .and_then(|coordinator| coordinator.finish_stop());
        if let Some(reason) = deferred {
            drain_now(&app, reason);
        }
    });
}

impl DrainVerdict {
    pub fn describe(self) -> &'static str {
        match self {
            Self::Drained => "the runtime is stopped",
            Self::Failed(category) => category.describe(),
            Self::OwnershipUnknown => "the running proxy could not be identified",
        }
    }
}

/// Handle `RunEvent::ExitRequested`.
pub fn on_exit_requested(app: &AppHandle, code: Option<i32>, api: &ExitRequestApi) {
    // `AppHandle::restart` documents that `prevent_exit` is ignored for its own exit code, so a
    // restart cannot be held here even to drain. The update path therefore drains before it
    // restarts, and this branch only records the reason so nothing reads the restart as a quit.
    if code == Some(tauri::RESTART_EXIT_CODE) {
        if let Some(coordinator) = app.try_state::<ExitCoordinator>() {
            coordinator.claim(ExitReason::CoordinatedRestart);
        }
        return;
    }
    let Some(coordinator) = app.try_state::<ExitCoordinator>() else {
        return;
    };
    match coordinator.decision() {
        ExitDecision::Hide => {
            api.prevent_exit();
            hide_windows(app);
        }
        ExitDecision::Wait => api.prevent_exit(),
        ExitDecision::Refuse => api.prevent_exit(),
        ExitDecision::Drain(reason) => {
            api.prevent_exit();
            start_drain(app, reason);
        }
        ExitDecision::Proceed => {}
    }
}

/// Drain and then ask to end again.
pub fn start_drain(app: &AppHandle, reason: ExitReason) {
    let Some(coordinator) = app.try_state::<ExitCoordinator>() else {
        return;
    };
    let Some(reason) = coordinator.claim_drain(reason) else {
        return;
    };
    drain_now(app, reason);
}

/// Run the drain for a reason the coordinator has already moved to draining for.
pub fn drain_now(app: &AppHandle, reason: ExitReason) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        finish_and_exit_after(&app, reason).await;
    });
}

async fn finish_and_exit_after(app: &AppHandle, reason: ExitReason) {
    let verdict = drain_current(app, false).await;
    if let Some(coordinator) = app.try_state::<ExitCoordinator>() {
        coordinator.finish_drain(verdict);
    }
    match (reason, verdict) {
        (ExitReason::UserQuit, _) => app.exit(0),
        (ExitReason::CoordinatedRestart, DrainVerdict::Drained) => {
            crate::process_spawn::with_launcher(|| app.restart());
        }
        (ExitReason::CoordinatedRestart, _) => {
            crate::logging::log_once("the update restart was refused", verdict.describe());
        }
    }
}

/// Prepare for an update's restart: confirm ownership, drain, and confirm the child is gone.
///
/// Awaited, because the pinned updater's Windows install ends this process itself: the stop has to
/// be finished before the installer is started at all.
pub async fn prepare_restart(app: &AppHandle) -> RestartReadiness {
    let Some(reason) = app
        .try_state::<ExitCoordinator>()
        .and_then(|coordinator| coordinator.claim_restart_drain())
    else {
        return RestartReadiness::Busy;
    };
    if reason != ExitReason::CoordinatedRestart {
        // A quit claimed the exit first. It owns the drain now, and the update does not install
        // into an app that is on its way out.
        drain_now(app, reason);
        return RestartReadiness::Busy;
    }
    let drained = drain_current(app, true).await;
    let verdict = with_service_stopped(drained, || async {
        let deadline = Instant::now() + runtime_stop::DEADLINE;
        crate::service_resume::stop_for_update(app, deadline).await
    })
    .await;
    if let Some(coordinator) = app.try_state::<ExitCoordinator>() {
        coordinator.finish_drain(verdict);
    }
    RestartReadiness::after_drain(drained, verdict)
}

/// A service running this app's own executable is not this app's child, so the drain left it
/// serving: when this app never started a runtime, and when its child has since given the port to
/// that service (the drain then reads the listener as foreign). What the bundled resolve sees live
/// decides, not what this process once spawned; the installer would otherwise meet that file in
/// use. Only after a drain that succeeded; a stop that fails keeps the installer from starting
/// (#8938).
async fn with_service_stopped<F, Fut>(verdict: DrainVerdict, stop: F) -> DrainVerdict
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    if verdict != DrainVerdict::Drained {
        return verdict;
    }
    match stop().await {
        Ok(()) => DrainVerdict::Drained,
        Err(reason) => {
            crate::logging::log_once(
                "the background service could not be stopped for the update",
                &reason,
            );
            DrainVerdict::Failed(runtime_stop::StopFailureCategory::Unknown)
        }
    }
}

/// Come back, once the installer has finished and returned.
pub fn complete_restart(app: &AppHandle) -> ! {
    crate::process_spawn::with_launcher(|| app.restart())
}

/// Stop the runtime this app owns and confirm it is gone.
///
/// Ownership is re-established here rather than read off a flag. A flag set when the child was
/// spawned says nothing about the process answering the endpoint now: the child can have exited and
/// a service can have taken the port back. Sending an owner's stop to that listener is sending it
/// to somebody else's runtime, so the pid is checked first and a listener that cannot be identified
/// is left alone.
///
/// The stop itself is the bundled `ocx stop` (D4), not a management call from inside this process.
/// The CLI's stop owns the receipt-backed teardown, the drain, the Windows respawn verification and
/// the client-configuration restore, and an in-process endpoint cannot own its own teardown: launchd
/// and systemd can terminate the request handler during self-unload. Nothing kills the child either
/// — the original path did, with `CommandChild::kill()`, a SIGKILL on Unix that cut off exactly the
/// work the CLI's stop exists to finish.
async fn drain_current(app: &AppHandle, for_update: bool) -> DrainVerdict {
    let Some((proxy, child_pid, watch)) = app
        .try_state::<AppState>()
        .map(|state| (state.proxy(), state.child_pid(), state.watch.clone()))
    else {
        return DrainVerdict::OwnershipUnknown;
    };
    let Some(proxy) = proxy else {
        // Nothing resolved, so there is nothing of ours listening anywhere.
        return DrainVerdict::Drained;
    };
    let Some(child_pid) = child_pid else {
        // This app never started a runtime, so it does not stop one.
        return DrainVerdict::Drained;
    };
    // A listener that is not the recorded child (a stale child record whose port a service took) is
    // left alone and counts as drained; the update path then stops such a service (#8938).
    match confirm(&proxy, child_pid, &watch).await {
        Ownership::Gone => DrainVerdict::Drained,
        Ownership::Foreign => DrainVerdict::Drained,
        Ownership::Unknown => DrainVerdict::OwnershipUnknown,
        Ownership::Ours => {
            let deadline = Instant::now() + runtime_stop::DEADLINE;
            let result = runtime_stop::run(app, deadline).await;
            if result.is_stopped()
                || (for_update && update_drain::settled(&result, &proxy, &watch, deadline).await)
            {
                DrainVerdict::Drained
            } else {
                // The CLI's own outcome and exit code, carried rather than reinterpreted. A stop
                // that did not end in exit 0 with the runtime down is a stop that did not happen.
                crate::logging::log_once("the bundled stop did not complete", &result.describe());
                let category = result.failure_category().unwrap_or_default();
                DrainVerdict::Failed(category)
            }
        }
    }
}

enum Ownership {
    /// The process answering is the child this app started.
    Ours,
    /// Something else holds the port.
    Foreign,
    /// Nothing is listening, and the child has reported its own exit.
    Gone,
    /// The listener could not be identified.
    Unknown,
}

async fn confirm(proxy: &ProxyClient, child_pid: u32, watch: &sidecar::SidecarWatch) -> Ownership {
    match proxy.identify().await {
        Ok(identity) if identity.pid == child_pid => Ownership::Ours,
        Ok(_) => Ownership::Foreign,
        Err(error) if error.is_unreachable() => {
            // Nothing is listening. That is only proof the child is gone if the child said so.
            if watch.exit().is_some() {
                Ownership::Gone
            } else {
                Ownership::Unknown
            }
        }
        Err(_) => Ownership::Unknown,
    }
}

fn hide_windows(app: &AppHandle) {
    // Route the tray popup through `popup::hide` so its own visibility bridge and WebView2
    // controller suspension run instead of bypassing `popup::set_visibility` (#9596).
    crate::popup::hide(app);
    for window in app.webview_windows().values() {
        if window.label() == "usage-popup" {
            continue;
        }
        window::hide(window);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        decide, with_service_stopped, AbortedRestart, DrainVerdict, ExitCoordinator, ExitDecision,
        ExitPhase, ExitReason, RestartReadiness, Supervision,
    };
    use crate::runtime_stop::StopFailureCategory;
    use crate::tray_availability::TrayAvailability;

    #[test]
    fn a_stale_child_record_still_stops_the_service_before_the_installer_runs() {
        // The recorded child exited and a service took the port: the drain reads that listener as
        // foreign and reports drained (pinned in tests/clients/desktop-exit-ownership.test.ts).
        // The service stop then runs, and only its success lets the installer start (#8938).
        let refused =
            tauri::async_runtime::block_on(with_service_stopped(DrainVerdict::Drained, || async {
                Err("ocx service stop exited with 1".to_owned())
            }));
        assert_eq!(refused, DrainVerdict::Failed(StopFailureCategory::Unknown));
        assert_eq!(
            RestartReadiness::after_drain(DrainVerdict::Drained, refused),
            RestartReadiness::ServicePreparationFailed
        );
        let stopped =
            tauri::async_runtime::block_on(with_service_stopped(DrainVerdict::Drained, || async {
                Ok(())
            }));
        assert_eq!(stopped, DrainVerdict::Drained);
        assert_eq!(
            RestartReadiness::after_drain(DrainVerdict::Drained, stopped),
            RestartReadiness::Ready
        );
        // A drain that did not finish never reaches the service stop.
        let failed = DrainVerdict::Failed(StopFailureCategory::Unknown);
        for verdict in [failed, DrainVerdict::OwnershipUnknown] {
            let kept = tauri::async_runtime::block_on(with_service_stopped(verdict, || async {
                panic!("the service stop must not run after an unfinished drain")
            }));
            assert_eq!(kept, verdict);
            let expected = if verdict == failed {
                RestartReadiness::DrainFailed(StopFailureCategory::Unknown)
            } else {
                RestartReadiness::OwnershipUnknown
            };
            assert_eq!(RestartReadiness::after_drain(verdict, kept), expected);
            assert_eq!(
                RestartReadiness::after_drain(verdict, DrainVerdict::Drained),
                expected
            );
        }
    }

    #[test]
    fn stop_quit_and_update_stop_wanting_a_runtime_and_only_a_resume_restores_it() {
        let coordinator = ExitCoordinator::new();
        assert!(coordinator.supervision_allowed());
        assert!(coordinator.begin_stop());
        assert!(!coordinator.supervision().wanted);
        assert_eq!(coordinator.finish_stop(), None);
        // Back to Idle and still not wanted: the stop was the person's intent, not a phase.
        assert_eq!(coordinator.phase(), ExitPhase::Idle);
        assert!(!coordinator.supervision_allowed());
        coordinator.resume();
        assert!(coordinator.supervision_allowed());

        for reason in [ExitReason::UserQuit, ExitReason::CoordinatedRestart] {
            let coordinator = ExitCoordinator::new();
            assert_eq!(coordinator.claim_drain(reason), Some(reason));
            assert!(!coordinator.supervision().wanted);
        }
        // A stop that could not take the phase stopped nothing, so it changes nothing either.
        let coordinator = ExitCoordinator::new();
        assert!(coordinator.begin_spawn());
        assert!(!coordinator.begin_stop());
        assert!(coordinator.supervision().wanted);
    }

    #[test]
    fn supervision_is_allowed_only_idle_wanted_and_with_no_ending_claimed() {
        for phase in [
            ExitPhase::Spawning,
            ExitPhase::Stopping,
            ExitPhase::Draining,
            ExitPhase::Drained,
            ExitPhase::DrainFailed,
            ExitPhase::OwnershipUnknown,
        ] {
            let supervision = Supervision {
                phase,
                wanted: true,
                reason_set: false,
            };
            assert!(!supervision.allowed(), "{phase:?}");
        }
        let idle = Supervision {
            phase: ExitPhase::Idle,
            wanted: true,
            reason_set: false,
        };
        assert!(idle.allowed());
        assert!(!Supervision {
            wanted: false,
            ..idle
        }
        .allowed());
        assert!(!Supervision {
            reason_set: true,
            ..idle
        }
        .allowed());
        let coordinator = ExitCoordinator::new();
        coordinator.claim(ExitReason::UserQuit);
        assert!(!coordinator.supervision_allowed());
    }

    #[test]
    fn a_failed_update_returns_the_app_to_a_running_runtime() {
        for verdict in [
            DrainVerdict::Drained,
            DrainVerdict::Failed(StopFailureCategory::Unknown),
            DrainVerdict::OwnershipUnknown,
        ] {
            let coordinator = ExitCoordinator::new();
            coordinator.set_tray(TrayAvailability::Available);
            assert_eq!(
                coordinator.claim_drain(ExitReason::CoordinatedRestart),
                Some(ExitReason::CoordinatedRestart)
            );
            coordinator.finish_drain(verdict);
            let left = coordinator.phase();
            assert_eq!(
                coordinator.abort_restart(),
                Some(AbortedRestart {
                    phase: left,
                    runtime_was_wanted: true,
                })
            );
            assert_eq!(coordinator.phase(), ExitPhase::Idle);
            // A bare close hides again instead of quitting out of a terminal phase.
            assert_eq!(coordinator.decision(), ExitDecision::Hide);
            assert!(coordinator.supervision_allowed());
            assert!(coordinator.begin_spawn());
        }
    }

    #[test]
    fn a_failed_update_preserves_a_completed_tray_stop() {
        let coordinator = ExitCoordinator::new();
        coordinator.set_tray(TrayAvailability::Available);
        assert!(coordinator.begin_stop());
        assert_eq!(coordinator.finish_stop(), None);
        assert!(!coordinator.supervision().wanted);

        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            Some(ExitReason::CoordinatedRestart)
        );
        coordinator.finish_drain(DrainVerdict::Drained);
        assert_eq!(
            coordinator.abort_restart(),
            Some(AbortedRestart {
                phase: ExitPhase::Drained,
                runtime_was_wanted: false,
            })
        );
        assert_eq!(coordinator.phase(), ExitPhase::Idle);
        assert_eq!(coordinator.decision(), ExitDecision::Hide);
        assert!(!coordinator.supervision_allowed());
    }

    #[test]
    fn only_an_unfinished_drain_names_the_tray_stop_and_that_stop_outlasts_another_failure() {
        let drain_failed = RestartReadiness::DrainFailed(StopFailureCategory::Unknown);
        assert_eq!(
            drain_failed.recovery(true),
            Some("Choose Stop proxy in the tray menu, then select Install update again.")
        );
        // Without a tray there is no Stop item to name.
        assert_eq!(drain_failed.recovery(false), None);
        for readiness in [
            RestartReadiness::Ready,
            RestartReadiness::ServicePreparationFailed,
            RestartReadiness::OwnershipUnknown,
            RestartReadiness::Busy,
        ] {
            assert_eq!(readiness.recovery(true), None);
            assert_eq!(readiness.recovery(false), None);
        }

        // The step holds only if the tray's Stop keeps the supervisor from bringing the old
        // runtime back, even when the install that follows fails to drain once more (#9674).
        let coordinator = ExitCoordinator::new();
        coordinator.set_tray(TrayAvailability::Available);
        assert!(coordinator.begin_stop());
        assert_eq!(coordinator.finish_stop(), None);
        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            Some(ExitReason::CoordinatedRestart)
        );
        coordinator.finish_drain(DrainVerdict::Failed(StopFailureCategory::Unknown));
        assert_eq!(
            coordinator.abort_restart(),
            Some(AbortedRestart {
                phase: ExitPhase::DrainFailed,
                runtime_was_wanted: false,
            })
        );
        assert!(!coordinator.supervision_allowed());
    }

    #[test]
    fn an_update_during_a_stop_or_a_start_is_refused_and_leaves_nothing_to_run_later() {
        // Following the recovery, Install can land while the tray's Stop is still running. An
        // update deferred there would be run by finish_stop as a restart that installs nothing.
        let coordinator = ExitCoordinator::new();
        assert!(coordinator.begin_stop());
        assert_eq!(coordinator.claim_restart_drain(), None);
        assert_eq!(coordinator.phase(), ExitPhase::Stopping);
        assert_eq!(coordinator.abort_restart(), None);
        assert_eq!(coordinator.finish_stop(), None);
        assert_eq!(coordinator.phase(), ExitPhase::Idle);
        // Once the stop is done, the retried install claims the drain as before.
        assert_eq!(
            coordinator.claim_restart_drain(),
            Some(ExitReason::CoordinatedRestart)
        );

        // The same holds while a runtime is starting, and the start keeps the wish for a runtime.
        let starting = ExitCoordinator::new();
        assert!(starting.begin_spawn());
        assert_eq!(starting.claim_restart_drain(), None);
        assert_eq!(starting.finish_spawn(), None);
        assert!(starting.supervision().wanted);

        // A quit still waits for the stop and runs after it.
        let quitting = ExitCoordinator::new();
        assert!(quitting.begin_stop());
        assert_eq!(quitting.claim_drain(ExitReason::UserQuit), None);
        assert_eq!(quitting.finish_stop(), Some(ExitReason::UserQuit));
    }

    #[test]
    fn a_startup_retry_during_an_update_drain_is_not_overwritten_by_abort() {
        let coordinator = ExitCoordinator::new();
        coordinator.set_tray(TrayAvailability::Available);
        assert!(coordinator.begin_stop());
        assert_eq!(coordinator.finish_stop(), None);
        assert!(!coordinator.supervision().wanted);

        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            Some(ExitReason::CoordinatedRestart)
        );
        coordinator.resume();
        // The ending claim still prevents supervision until the failed update is handed back.
        assert!(!coordinator.supervision_allowed());
        coordinator.finish_drain(DrainVerdict::Drained);
        assert_eq!(
            coordinator.abort_restart(),
            Some(AbortedRestart {
                phase: ExitPhase::Drained,
                runtime_was_wanted: true,
            })
        );
        assert!(coordinator.supervision_allowed());
    }

    #[test]
    fn a_retry_between_update_attempts_survives_the_second_claim() {
        let coordinator = ExitCoordinator::new();
        coordinator.set_tray(TrayAvailability::Available);
        assert!(coordinator.begin_stop());
        assert_eq!(coordinator.finish_stop(), None);

        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            Some(ExitReason::CoordinatedRestart)
        );
        coordinator.finish_drain(DrainVerdict::Drained);
        coordinator.resume();
        // The next install attempt finds the drain settled and clears `wanted` again.
        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            None
        );
        assert_eq!(
            coordinator.abort_restart(),
            Some(AbortedRestart {
                phase: ExitPhase::Drained,
                runtime_was_wanted: true,
            })
        );
        assert!(coordinator.supervision_allowed());
    }

    #[test]
    fn a_quit_or_a_drain_in_flight_is_never_aborted() {
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::UserQuit);
        coordinator.finish_drain(DrainVerdict::Drained);
        assert_eq!(coordinator.abort_restart(), None);
        assert_eq!(coordinator.phase(), ExitPhase::Drained);
        assert_eq!(coordinator.decision(), ExitDecision::Proceed);
        // A restart still draining belongs to whoever runs it.
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::CoordinatedRestart);
        assert_eq!(coordinator.abort_restart(), None);
        assert_eq!(coordinator.phase(), ExitPhase::Draining);
    }
    #[test]
    fn a_bare_gesture_hides_when_there_is_a_tray_to_come_back_from() {
        assert_eq!(decide(ExitPhase::Idle, None, true), ExitDecision::Hide);
    }
    #[test]
    fn a_bare_gesture_quits_through_the_drain_when_there_is_no_tray() {
        assert_eq!(
            decide(ExitPhase::Idle, None, false),
            ExitDecision::Drain(ExitReason::UserQuit)
        );
    }
    #[test]
    fn an_explicit_quit_drains_even_though_a_tray_exists() {
        assert_eq!(
            decide(ExitPhase::Idle, Some(ExitReason::UserQuit), true),
            ExitDecision::Drain(ExitReason::UserQuit)
        );
    }

    #[test]
    fn every_in_flight_phase_holds_the_exit() {
        for phase in [
            ExitPhase::Spawning,
            ExitPhase::Stopping,
            ExitPhase::Draining,
        ] {
            assert_eq!(
                decide(phase, Some(ExitReason::UserQuit), true),
                ExitDecision::Wait
            );
            assert_eq!(decide(phase, None, false), ExitDecision::Wait);
        }
    }
    #[test]
    fn only_a_reported_drain_lets_the_process_end() {
        assert_eq!(
            decide(ExitPhase::Drained, Some(ExitReason::UserQuit), true),
            ExitDecision::Proceed
        );
    }

    #[test]
    fn a_quit_tolerates_a_failed_drain_and_a_restart_refuses_it() {
        for phase in [ExitPhase::DrainFailed, ExitPhase::OwnershipUnknown] {
            assert_eq!(
                decide(phase, Some(ExitReason::UserQuit), true),
                ExitDecision::Proceed
            );
            assert_eq!(
                decide(phase, Some(ExitReason::CoordinatedRestart), true),
                ExitDecision::Refuse
            );
        }
    }
    #[test]
    fn a_failed_drain_is_not_recorded_as_a_drain() {
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::CoordinatedRestart);
        coordinator.finish_drain(DrainVerdict::Failed(StopFailureCategory::Unknown));
        assert_eq!(coordinator.phase(), ExitPhase::DrainFailed);
        // The restart that asked for it does not get to proceed on that.
        assert_eq!(coordinator.decision(), ExitDecision::Refuse);
    }
    #[test]
    fn an_unidentified_runtime_is_its_own_state() {
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::CoordinatedRestart);
        coordinator.finish_drain(DrainVerdict::OwnershipUnknown);
        assert_eq!(coordinator.phase(), ExitPhase::OwnershipUnknown);
        assert_eq!(coordinator.decision(), ExitDecision::Refuse);
    }

    #[test]
    fn a_refused_restart_can_be_tried_again() {
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::CoordinatedRestart);
        coordinator.finish_drain(DrainVerdict::Failed(StopFailureCategory::Unknown));
        // The update stayed pending, so pressing Install again runs the stop again rather than
        // finding the app permanently unable to try.
        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            Some(ExitReason::CoordinatedRestart)
        );
        assert_eq!(coordinator.phase(), ExitPhase::Draining);
        coordinator.finish_drain(DrainVerdict::Drained);
        assert_eq!(coordinator.decision(), ExitDecision::Proceed);
    }

    #[test]
    fn a_successful_drain_is_not_re_entered() {
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::UserQuit);
        coordinator.finish_drain(DrainVerdict::Drained);
        assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
    }

    #[test]
    fn the_first_claimed_reason_wins_the_drain() {
        let coordinator = ExitCoordinator::new();
        coordinator.claim(ExitReason::UserQuit);
        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            Some(ExitReason::UserQuit)
        );
        assert_eq!(coordinator.phase(), ExitPhase::Draining);
    }

    #[test]
    fn only_one_caller_owns_the_drain() {
        let coordinator = ExitCoordinator::new();
        assert_eq!(
            coordinator.claim_drain(ExitReason::UserQuit),
            Some(ExitReason::UserQuit)
        );
        assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
        coordinator.finish_drain(DrainVerdict::Drained);
        assert_eq!(coordinator.phase(), ExitPhase::Drained);
        assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
    }

    #[test]
    fn a_stop_and_a_spawn_both_hold_the_runtime_alone() {
        for begin in [ExitPhase::Spawning, ExitPhase::Stopping] {
            let coordinator = ExitCoordinator::new();
            let started = match begin {
                ExitPhase::Spawning => coordinator.begin_spawn(),
                _ => coordinator.begin_stop(),
            };
            assert!(started);
            assert!(!coordinator.begin_spawn());
            assert!(!coordinator.begin_stop());
            assert_eq!(coordinator.decision(), ExitDecision::Wait);
        }
    }

    #[test]
    fn a_quit_during_a_stop_is_deferred_rather_than_lost() {
        let coordinator = ExitCoordinator::new();
        assert!(coordinator.begin_stop());
        assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
        assert_eq!(coordinator.phase(), ExitPhase::Stopping);
        assert_eq!(coordinator.finish_stop(), Some(ExitReason::UserQuit));
        assert_eq!(coordinator.phase(), ExitPhase::Draining);
        assert_eq!(coordinator.finish_stop(), None);
    }

    #[test]
    fn a_quit_during_a_spawn_is_deferred_rather_than_lost() {
        let coordinator = ExitCoordinator::new();
        assert!(coordinator.begin_spawn());
        assert_eq!(coordinator.decision(), ExitDecision::Wait);
        assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
        assert_eq!(coordinator.finish_spawn(), Some(ExitReason::UserQuit));
        assert_eq!(coordinator.phase(), ExitPhase::Draining);
    }

    #[test]
    fn a_deferred_update_restart_keeps_its_own_reason() {
        let coordinator = ExitCoordinator::new();
        assert!(coordinator.begin_spawn());
        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            None
        );
        assert_eq!(
            coordinator.finish_spawn(),
            Some(ExitReason::CoordinatedRestart)
        );
    }

    #[test]
    fn an_undrained_runtime_is_never_reported_as_ready_to_install_over() {
        assert_eq!(RestartReadiness::Ready.describe(), "the runtime is stopped");
        for refused in [
            RestartReadiness::DrainFailed(StopFailureCategory::Unknown),
            RestartReadiness::ServicePreparationFailed,
            RestartReadiness::OwnershipUnknown,
            RestartReadiness::Busy,
        ] {
            assert_ne!(refused, RestartReadiness::Ready);
            assert!(!refused.describe().is_empty());
        }
    }

    #[test]
    fn the_tray_verdict_replaces_the_platform_assumption() {
        let coordinator = ExitCoordinator::new();
        assert_eq!(
            coordinator.hides_to_tray(),
            TrayAvailability::assumed().hides_to_tray()
        );
        coordinator.set_tray(TrayAvailability::Unavailable);
        assert!(!coordinator.hides_to_tray());
        assert_eq!(
            coordinator.decision(),
            ExitDecision::Drain(ExitReason::UserQuit)
        );
        coordinator.set_tray(TrayAvailability::Available);
        assert_eq!(coordinator.decision(), ExitDecision::Hide);
    }
}
