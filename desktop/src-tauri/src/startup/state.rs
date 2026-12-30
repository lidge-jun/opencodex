use super::{
    diagnostic, elapsed, emit, report, ConsentState, Expiry, Mode, Progress, Registration, RunCtx,
    Target, PHASES,
};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex, MutexGuard, PoisonError,
};
use tokio::sync::oneshot;
use tokio::time::{Duration, Instant};

/// Grace past [`super::DEADLINE`] so the run's own richer failure wins over the guard's generic stall.
const SETTLE_GRACE: Duration = Duration::from_secs(2);

/// Named states of the startup sequence.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Initial state before the first report; intentionally absent from [`PHASES`].
    NotStarted,
    Registering,
    Resolving,
    Probing,
    Attaching,
    TakingOver,
    Starting,
    Waiting,
    Ready,
    Failed,
}

impl Phase {
    pub fn label(self) -> &'static str {
        match self {
            Self::NotStarted => "Waiting for the startup sequence to begin",
            Self::Registering => "Registering the tray and the login item",
            Self::Resolving => "Resolving the configuration home and port",
            Self::Probing => "Looking for a runtime that is already listening",
            Self::Attaching => "Attaching to the runtime that answered",
            Self::TakingOver => "Taking over the runtime that was already listening",
            Self::Starting => "Starting the bundled runtime",
            Self::Waiting => "Waiting for the runtime to report healthy",
            Self::Ready => "Ready",
            Self::Failed => "OpenCodex could not start its runtime",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Ready | Self::Failed)
    }

    pub fn from_id(id: &str) -> Option<Self> {
        PHASES.into_iter().find(|phase| phase.id() == id)
    }
}

impl Progress {
    pub(crate) fn new(phase: Phase, elapsed_ms: u64) -> Self {
        Self {
            phase: phase.id(),
            label: phase.label(),
            detail: None,
            completed: Vec::new(),
            failed_phase: None,
            elapsed_ms,
            dashboard: None,
            diagnostic: None,
            can_retry: phase == Phase::Failed,
            consent: None,
        }
    }
}

pub(super) struct Live {
    pub(super) latest: Progress,
    reported: Vec<&'static str>,
    pub(super) consent: ConsentState,
    deadline: Instant,
}

impl Live {
    pub(super) fn is_settled(&self) -> bool {
        self.latest.phase == Phase::Ready.id() || self.latest.phase == Phase::Failed.id()
    }

    /// Record the latest state; refuses updates once a terminal state is published.
    pub(super) fn publish(&mut self, progress: &mut Progress, failed_in: Option<Phase>) -> bool {
        if self.is_settled() {
            return false;
        }
        if !self.reported.contains(&progress.phase)
            && progress.phase != Phase::Ready.id()
            && progress.phase != Phase::Failed.id()
        {
            self.reported.push(progress.phase);
        }
        progress.completed = self
            .reported
            .iter()
            .copied()
            .filter(|id| *id != progress.phase)
            .collect();
        progress.failed_phase = failed_in.map(Phase::id);
        self.latest = progress.clone();
        true
    }
}

/// Managed startup state: latest progress, single-flight guard, consent gate, and one-time registration.
pub struct Startup {
    live: Mutex<Live>,
    /// Serializes state publication with synchronous event dispatch. Acquired before `live`, never across `.await`.
    pub(super) reporting: Mutex<()>,
    pub(super) running: AtomicBool,
    pub(super) recovering: AtomicBool,
    /// Set when the port is held by an unusable listener so the supervisor parks instead of looping.
    held: Mutex<Option<crate::supervisor::Held>>,
    /// Consumed once per run so repeated open actions do not reload the React dashboard.
    dashboard_loaded: AtomicBool,
    /// Bridges an explicit open arriving during startup with `finish()` after Ready.
    dashboard_requested: AtomicBool,
    /// Monotonic run id preventing an old deadline guard from failing a retried run.
    pub(super) generation: AtomicU64,
    registered: Mutex<Option<Registration>>,
}

impl Startup {
    pub fn new() -> Self {
        Self {
            live: Mutex::new(Live {
                latest: Progress::new(Phase::NotStarted, 0),
                reported: Vec::new(),
                consent: ConsentState::Idle,
                deadline: Instant::now(),
            }),
            reporting: Mutex::new(()),
            running: AtomicBool::new(false),
            recovering: AtomicBool::new(false),
            held: Mutex::new(None),
            dashboard_loaded: AtomicBool::new(false),
            dashboard_requested: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            registered: Mutex::new(None),
        }
    }

    pub(super) fn live(&self) -> MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn registration(&self) -> Option<Registration> {
        self.registered
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    pub(super) fn remember_registration(&self, registration: Registration) {
        *self
            .registered
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(registration);
    }

    pub fn latest(&self) -> Progress {
        self.live().latest.clone()
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::Acquire)
    }

    pub fn is_ready(&self) -> bool {
        self.live().latest.phase == Phase::Ready.id()
    }

    pub(super) fn mode(&self) -> Mode {
        if self.recovering.load(Ordering::Acquire) {
            Mode::Recover
        } else {
            Mode::Launch
        }
    }

    fn held_slot(&self) -> MutexGuard<'_, Option<crate::supervisor::Held>> {
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn note_held(&self, pid: Option<u32>) {
        *self.held_slot() = Some(crate::supervisor::Held { pid });
    }

    pub(super) fn take_held(&self) -> Option<crate::supervisor::Held> {
        self.held_slot().take()
    }

    /// Record the user's answer to a pending takeover prompt; no-op if no prompt is active.
    pub fn decide_takeover(&self, approved: bool) {
        let mut live = self.live();
        match std::mem::replace(&mut live.consent, ConsentState::Idle) {
            ConsentState::Pending(sender) => {
                live.consent = ConsentState::Answered;
                let _ = sender.send(approved);
            }
            prior => live.consent = prior,
        }
    }

    /// Register a pending takeover prompt unless this run has already settled.
    pub(crate) fn await_consent(&self) -> Option<oneshot::Receiver<bool>> {
        let mut live = self.live();
        if live.is_settled() {
            return None;
        }
        let (sender, receiver) = oneshot::channel();
        live.consent = ConsentState::Pending(sender);
        Some(receiver)
    }

    /// Publish the moved deadline and clear consent state in one critical section.
    pub(crate) fn resolve_consent(&self, mut deadline: Instant, approved: bool) -> Instant {
        if approved && cfg!(target_os = "windows") {
            deadline += Duration::from_secs(60);
        }
        let mut live = self.live();
        live.deadline = deadline;
        live.consent = ConsentState::Idle;
        deadline
    }

    pub(super) fn set_deadline(&self, deadline: Instant) {
        self.live().deadline = deadline;
    }

    pub(super) fn restart(&self) {
        // Dropping any pending sender makes the waiting run observe a declined decision.
        let mut live = self.live();
        live.consent = ConsentState::Idle;
        live.reported.clear();
        live.latest = Progress::new(Phase::NotStarted, 0);
        *self.held_slot() = None;
        self.dashboard_loaded.store(false, Ordering::SeqCst);
        self.dashboard_requested.store(false, Ordering::SeqCst);
    }

    pub(super) fn should_navigate_dashboard(&self) -> bool {
        !self.dashboard_loaded.swap(true, Ordering::SeqCst)
    }

    pub(super) fn navigation_failed(&self) {
        self.dashboard_loaded.store(false, Ordering::SeqCst);
    }

    pub(super) fn request_dashboard(&self) {
        self.dashboard_requested.store(true, Ordering::SeqCst);
    }

    pub(super) fn dashboard_requested(&self) -> bool {
        self.dashboard_requested.load(Ordering::SeqCst)
    }

    pub(super) fn ready_dashboard(&self) -> Option<String> {
        let progress = self.latest();
        (progress.phase == Phase::Ready.id())
            .then_some(progress.dashboard)
            .flatten()
    }

    #[cfg(test)]
    pub(super) fn settled(&self) -> bool {
        self.live().is_settled()
    }

    pub(super) fn publish(&self, progress: &mut Progress, failed_in: Option<Phase>) -> bool {
        let mut live = self.live();
        live.publish(progress, failed_in)
    }

    pub(super) fn with_reporting<T>(&self, report: impl FnOnce() -> T) -> T {
        let _reporting = self
            .reporting
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        report()
    }

    /// Atomic expiry check combining generation, terminal state, consent state, and failure publish.
    pub(super) fn expire_run(&self, started: Instant, generation: u64, reason: String) -> Expiry {
        let mut live = self.live();
        if self.generation.load(Ordering::Acquire) != generation || live.is_settled() {
            return Expiry::Dead;
        }
        if !matches!(live.consent, ConsentState::Idle) {
            return Expiry::Blocked;
        }
        let wake = live.deadline + SETTLE_GRACE;
        if wake > Instant::now() {
            return Expiry::Waiting(wake);
        }
        match self.settle_locked(&mut live, started, generation, reason) {
            Some(progress) => Expiry::Fired(Box::new(progress)),
            None => Expiry::Dead,
        }
    }
}

impl Default for Startup {
    fn default() -> Self {
        Self::new()
    }
}

impl RunCtx<'_> {
    pub(crate) fn report(&self, phase: Phase, detail: Option<String>) {
        report(self.app, self.started, phase, detail);
    }

    pub(crate) fn fail(&self, target: Option<&Target>, phase: Phase, reason: String) {
        let elapsed_ms = elapsed(self.started);
        let mut progress = Progress::new(Phase::Failed, elapsed_ms);
        progress.diagnostic = Some(diagnostic(
            target.map(|target| (target.endpoint, target.home.clone())),
            self.registration,
            self.watch,
            phase,
            &reason,
            elapsed_ms,
        ));
        progress.detail = Some(reason);
        emit(self.app, progress, Some(phase));
    }
}
