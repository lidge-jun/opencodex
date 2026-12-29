//! Startup sequence orchestrator: establishes the tray/login surface first, then resolves,
//! attaches to, takes over, or starts the bundled runtime under one bounded deadline.

use crate::{
    auth::Auth,
    endpoint::ProxyEndpoint,
    first_run, identity, ownership,
    proxy::{ProxyClient, RuntimeIdentity},
    resolve,
    sidecar::{self, SidecarWatch},
    startup_takeover,
    startup_types::{ConsentState, Expiry, ResumeOutcome, RunCtx, Target},
    tray_availability::{self, TrayAvailability},
    AppState,
};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, MutexGuard, PoisonError,
    },
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use tokio::time::{sleep, sleep_until, Duration, Instant};

pub use crate::startup_types::{
    phase_list, waits_on_child, ConsentPrompt, LaunchOrigin, Mode, PhaseInfo, Registration,
    AUTOSTART_FLAG,
};

/// Event the bootstrap page listens on.
pub const PHASE_EVENT: &str = "startup-phase";

/// Overall deadline for the entire startup sequence; every probe is bounded by remaining time.
pub const DEADLINE: Duration = Duration::from_secs(30);

pub(crate) const POLL: Duration = Duration::from_millis(250);

/// Grace past [`DEADLINE`] so the run's own richer failure wins over the guard's generic stall.
const SETTLE_GRACE: Duration = Duration::from_secs(2);

/// Whether this launch shows the main window.
/// Tray availability wins over autostart: a login launch hides only when a usable tray exists.
pub fn shows_window(origin: LaunchOrigin, tray: TrayAvailability) -> bool {
    !tray.is_available() || origin == LaunchOrigin::User
}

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

/// Ordered checklist phases sent to the bootstrap page (excludes [`Phase::NotStarted`]).
pub const PHASES: [Phase; 9] = [
    Phase::Registering,
    Phase::Resolving,
    Phase::Probing,
    Phase::Attaching,
    Phase::TakingOver,
    Phase::Starting,
    Phase::Waiting,
    Phase::Ready,
    Phase::Failed,
];

impl Phase {
    pub fn id(self) -> &'static str {
        match self {
            Self::NotStarted => "not-started",
            Self::Registering => "registering",
            Self::Resolving => "resolving",
            Self::Probing => "probing",
            Self::Attaching => "attaching",
            Self::TakingOver => "taking-over",
            Self::Starting => "starting",
            Self::Waiting => "waiting",
            Self::Ready => "ready",
            Self::Failed => "failed",
        }
    }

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

/// Progress snapshot emitted to and queried by the bootstrap page.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub phase: &'static str,
    pub label: &'static str,
    pub detail: Option<String>,
    pub completed: Vec<&'static str>,
    pub failed_phase: Option<&'static str>,
    pub elapsed_ms: u64,
    pub dashboard: Option<String>,
    pub diagnostic: Option<String>,
    pub can_retry: bool,
    pub consent: Option<ConsentPrompt>,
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

/// Fallback snapshot when [`Startup`] state is missing so the page shows a copyable failure.
pub fn unavailable() -> Progress {
    let reason =
        "the shell's startup state is not registered, so it cannot report on its own startup";
    let mut progress = Progress::new(Phase::Failed, 0);
    progress.diagnostic = Some(format!(
        "OpenCodex desktop {} on {}\nstate: {}\nreason: {reason}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        Phase::NotStarted.id(),
    ));
    progress.detail = Some(reason.to_owned());
    progress
}

struct Live {
    latest: Progress,
    reported: Vec<&'static str>,
    consent: ConsentState,
    deadline: Instant,
}

impl Live {
    fn is_settled(&self) -> bool {
        self.latest.phase == Phase::Ready.id() || self.latest.phase == Phase::Failed.id()
    }

    /// Record the latest state; refuses updates once a terminal state is published.
    fn publish(&mut self, progress: &mut Progress, failed_in: Option<Phase>) -> bool {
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
    reporting: Mutex<()>,
    running: AtomicBool,
    recovering: AtomicBool,
    /// Set when the port is held by an unusable listener so the supervisor parks instead of looping.
    held: Mutex<Option<crate::supervisor::Held>>,
    /// Consumed once per run so repeated open actions do not reload the React dashboard.
    dashboard_loaded: AtomicBool,
    /// Bridges an explicit open arriving during startup with `finish()` after Ready.
    dashboard_requested: AtomicBool,
    /// Monotonic run id preventing an old deadline guard from failing a retried run.
    generation: AtomicU64,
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

    fn live(&self) -> MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn registration(&self) -> Option<Registration> {
        self.registered
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn remember_registration(&self, registration: Registration) {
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

    fn mode(&self) -> Mode {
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

    fn take_held(&self) -> Option<crate::supervisor::Held> {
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

    fn set_deadline(&self, deadline: Instant) {
        self.live().deadline = deadline;
    }

    fn restart(&self) {
        // Dropping any pending sender makes the waiting run observe a declined decision.
        let mut live = self.live();
        live.consent = ConsentState::Idle;
        live.reported.clear();
        live.latest = Progress::new(Phase::NotStarted, 0);
        *self.held_slot() = None;
        self.dashboard_loaded.store(false, Ordering::SeqCst);
        self.dashboard_requested.store(false, Ordering::SeqCst);
    }

    fn should_navigate_dashboard(&self) -> bool {
        !self.dashboard_loaded.swap(true, Ordering::SeqCst)
    }

    fn navigation_failed(&self) {
        self.dashboard_loaded.store(false, Ordering::SeqCst);
    }

    fn request_dashboard(&self) {
        self.dashboard_requested.store(true, Ordering::SeqCst);
    }

    fn dashboard_requested(&self) -> bool {
        self.dashboard_requested.load(Ordering::SeqCst)
    }

    fn ready_dashboard(&self) -> Option<String> {
        let progress = self.latest();
        (progress.phase == Phase::Ready.id())
            .then_some(progress.dashboard)
            .flatten()
    }

    #[cfg(test)]
    fn settled(&self) -> bool {
        self.live().is_settled()
    }

    fn publish(&self, progress: &mut Progress, failed_in: Option<Phase>) -> bool {
        let mut live = self.live();
        live.publish(progress, failed_in)
    }

    fn with_reporting<T>(&self, report: impl FnOnce() -> T) -> T {
        let _reporting = self
            .reporting
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        report()
    }

    /// Idempotently publish a terminal failure for `generation` if it has not settled yet.
    fn settle(&self, started: Instant, generation: u64, reason: String) -> Option<Progress> {
        let mut live = self.live();
        self.settle_locked(&mut live, started, generation, reason)
    }

    fn settle_locked(
        &self,
        live: &mut Live,
        started: Instant,
        generation: u64,
        reason: String,
    ) -> Option<Progress> {
        if self.generation.load(Ordering::Acquire) != generation || live.is_settled() {
            return None;
        }
        let stalled_in = live.latest.phase;
        let elapsed_ms = elapsed(started);
        let mut progress = Progress::new(Phase::Failed, elapsed_ms);
        progress.diagnostic = Some(
            [
                format!(
                    "OpenCodex desktop {} on {}",
                    env!("CARGO_PKG_VERSION"),
                    std::env::consts::OS
                ),
                format!("state: {stalled_in}"),
                format!("reason: {reason}"),
                format!("elapsed: {elapsed_ms}ms"),
            ]
            .join("\n"),
        );
        progress.detail = Some(reason);
        live.publish(&mut progress, Phase::from_id(stalled_in));
        Some(progress)
    }

    /// Atomic expiry check combining generation, terminal state, consent state, and failure publish.
    fn expire_run(&self, started: Instant, generation: u64, reason: String) -> Expiry {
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

/// Start a launch or retry run unless one is already in flight.
pub fn begin(app: &AppHandle) {
    begin_with(app, Mode::Launch);
}

/// Start a run for `mode` unless one is already running, and notify the supervisor on completion.
pub fn begin_with(app: &AppHandle, mode: Mode) -> bool {
    let Some(startup) = app.try_state::<Startup>() else {
        return false;
    };
    if startup
        .running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return false;
    }
    startup
        .recovering
        .store(mode == Mode::Recover, Ordering::Release);
    startup.restart();
    let generation = startup.generation.fetch_add(1, Ordering::AcqRel) + 1;
    crate::recovery::begin_run(app, generation, mode == Mode::Recover);
    let started = Instant::now();
    startup.set_deadline(started + DEADLINE);
    let app = app.clone();

    let guard = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let Some(startup) = guard.try_state::<Startup>() else {
                return;
            };
            let expiry = startup.with_reporting(|| {
                let expiry = startup.expire_run(
                    started,
                    generation,
                    format!(
                        "the startup sequence did not finish within {} seconds",
                        DEADLINE.as_secs()
                    ),
                );
                if let Expiry::Fired(progress) = &expiry {
                    crate::recovery::failed(&guard, generation);
                    let _ = guard.emit(PHASE_EVENT, progress);
                }
                expiry
            });
            match expiry {
                Expiry::Dead => return,
                Expiry::Blocked => {
                    sleep(POLL).await;
                    continue;
                }
                Expiry::Waiting(wake) => {
                    sleep_until(wake).await;
                    continue;
                }
                Expiry::Fired(_) => return,
            }
        }
    });

    tauri::async_runtime::spawn(async move {
        run(&app, started).await;
        settle(
            &app,
            started,
            generation,
            "the startup sequence ended without reporting a result".to_owned(),
        );
        // Read outcome before clearing `running` so an immediate retry cannot answer for this run.
        let mut outcome = None;
        let mut held = None;
        if let Some(startup) = app.try_state::<Startup>() {
            outcome = Some(startup.latest());
            held = startup.take_held();
            startup.running.store(false, Ordering::Release);
        }
        let ready = outcome
            .as_ref()
            .is_some_and(|progress| progress.phase == Phase::Ready.id());
        let detail = outcome.and_then(|progress| progress.detail);
        let ended = match (ready, held) {
            (true, _) => crate::supervisor::RunOutcome::Ready,
            (false, Some(held)) => crate::supervisor::RunOutcome::Held(held),
            (false, None) => crate::supervisor::RunOutcome::Failed,
        };
        crate::supervisor::run_finished(&app, generation, mode, ended, detail.as_deref());
    });
    true
}

fn settle(app: &AppHandle, started: Instant, generation: u64, reason: String) {
    let Some(startup) = app.try_state::<Startup>() else {
        return;
    };
    startup.with_reporting(|| {
        if let Some(progress) = startup.settle(started, generation, reason) {
            crate::recovery::failed(app, generation);
            let _ = app.emit(PHASE_EVENT, progress);
        }
    });
}

async fn run(app: &AppHandle, started: Instant) {
    let mut deadline = started + DEADLINE;
    // Publish before any fallible lookup so the page distinguishes started from not-started.
    report(app, started, Phase::Registering, None);
    let Some(watch) = app.try_state::<AppState>().map(|state| state.watch.clone()) else {
        return;
    };
    let registration = register(app, deadline).await;
    let ctx = RunCtx {
        app,
        started,
        registration: &registration,
        watch: &watch,
    };
    ctx.report(
        Phase::Registering,
        Some(registration.login.describe().to_owned()),
    );

    ctx.report(Phase::Resolving, None);
    // Apply any Windows installer telemetry opt-out before resolving, attaching, or spawning.
    crate::installer_telemetry::apply(app, deadline).await;
    let resolution = resolve::run(app, deadline).await;
    let Some(answer) = resolution.resolved() else {
        let reason = resolution
            .reason()
            .unwrap_or("the runtime could not be resolved")
            .to_owned();
        ctx.fail(None, Phase::Resolving, reason);
        return;
    };
    let endpoint = answer.endpoint();
    let target = Target {
        endpoint,
        home: answer.home(),
    };
    crate::recovery::bind_home(app, &target.home);
    let proxy = match ProxyClient::new(endpoint, Auth::new(answer.home())) {
        Ok(proxy) => proxy,
        Err(error) => {
            ctx.fail(Some(&target), Phase::Resolving, error.to_string());
            return;
        }
    };
    if let Some(state) = app.try_state::<AppState>() {
        state.attach(proxy.clone());
    }
    ctx.report(
        Phase::Resolving,
        Some(format!(
            "{} with a configuration home of {}, resolved by the bundled CLI {}; {}",
            target.endpoint.url(""),
            target.home.display(),
            answer.cli_version,
            ownership::describe(&answer.ownership, registration.install_id.as_deref())
        )),
    );

    ctx.report(
        Phase::Probing,
        Some(match answer.liveness.status {
            resolve::Status::Live => "a runtime is already listening".to_owned(),
            resolve::Status::AbsentProven => {
                "no runtime is listening, and that absence was proven".to_owned()
            }
        }),
    );
    if cfg!(target_os = "macos")
        && answer.restart_bundled_service
        && answer.liveness.role.as_deref() != Some("client")
        && app
            .try_state::<Startup>()
            .is_some_and(|startup| startup.mode() == Mode::Launch)
    {
        startup_takeover::restart_stale_bundled_service(
            &ctx, &target, &proxy, answer, endpoint, deadline,
        )
        .await;
        return;
    }
    let mut took_over = false;
    if answer.scheduler_service_runs_this_cli() {
        crate::service_resume::finish_resume(app);
    }
    match resolve::live_verdict(&resolution) {
        resolve::LiveVerdict::Attach => {
            let consent = match registration.install_id.as_deref() {
                Some(install_id) => ownership::consent(&answer.ownership, install_id),
                None => ownership::Consent::Refuse,
            };
            let mode = app
                .try_state::<Startup>()
                .map_or(Mode::Launch, |startup| startup.mode());
            match attach_plan(consent, answer, mode) {
                AttachPlan::Guest(detail) => {
                    attach_as_guest(&ctx, &target, &proxy, endpoint, deadline, detail).await;
                    return;
                }
                AttachPlan::Refuse(detail) => {
                    if let Some(startup) = app.try_state::<Startup>() {
                        startup.note_held(answer.liveness.pid);
                    }
                    ctx.fail(Some(&target), Phase::Attaching, detail);
                    return;
                }
                AttachPlan::Ask => {
                    if !startup_takeover::handle_takeover_ask(
                        &ctx,
                        &mut deadline,
                        &target,
                        &proxy,
                        answer,
                    )
                    .await
                    {
                        return;
                    }
                    took_over = true;
                }
            }
        }
        resolve::LiveVerdict::Client => {
            let detail = "a Child's client runtime is listening; it serves Codex through its Home and the Child's dashboard, so this app attached to it and asked nothing".to_owned();
            attach_as_guest(&ctx, &target, &proxy, endpoint, deadline, detail).await;
            return;
        }
        resolve::LiveVerdict::Unusable(reason) => {
            if let Some(startup) = app.try_state::<Startup>() {
                startup.note_held(answer.liveness.pid);
            }
            ctx.fail(Some(&target), Phase::Attaching, reason);
            return;
        }
        resolve::LiveVerdict::NotLive => {}
    }
    if !took_over && !resolve::may_start(&resolution) {
        ctx.fail(
            Some(&target),
            Phase::Probing,
            "the runtime's liveness could not be established, so no runtime was started".to_owned(),
        );
        return;
    }

    // Wait on an app-spawned child that has not exited rather than starting a duplicate proxy.
    let owns_live_child = app
        .try_state::<AppState>()
        .is_some_and(|state| waits_on_child(state.child_age()))
        && watch.exit().is_none();
    let resumed = if owns_live_child || took_over {
        false
    } else {
        match resume_service(app, started, &answer.config_home, deadline).await {
            ResumeOutcome::NotRequested => false,
            ResumeOutcome::Started => true,
            ResumeOutcome::Failed(reason) => {
                ctx.fail(Some(&target), Phase::Starting, reason);
                return;
            }
        }
    };
    if owns_live_child {
        ctx.report(
            Phase::Starting,
            Some("the runtime this app started has not exited; waiting on it again".to_owned()),
        );
    } else if resumed {
        watch.reset();
    } else {
        ctx.report(Phase::Starting, None);
        watch.reset();
        match spawn_runtime(app, endpoint, &watch) {
            Some(Ok(())) => {}
            Some(Err(error)) => {
                ctx.fail(Some(&target), Phase::Starting, error);
                return;
            }
            None => return,
        }
    }

    ctx.report(Phase::Waiting, None);
    wait_for_healthy(&ctx, &target, &proxy, endpoint, deadline, resumed).await;
}

async fn wait_for_healthy(
    ctx: &RunCtx<'_>,
    target: &Target,
    proxy: &ProxyClient,
    endpoint: ProxyEndpoint,
    deadline: Instant,
    resumed: bool,
) {
    let (app, watch) = (ctx.app, ctx.watch);
    while Instant::now() < deadline {
        if matches!(proxy.alive_within(deadline).await, Some(Ok(_))) {
            if bind(app, proxy, deadline).await.is_none() {
                // Never send credentials to a listener that did not identify itself.
                ctx.fail(
                    Some(target),
                    Phase::Waiting,
                    "the runtime reported healthy but did not identify itself".to_owned(),
                );
                return;
            }
            if resumed {
                crate::service_resume::finish_resume(app);
            }
            finish(app, ctx.started, endpoint);
            return;
        }
        if let Some(exit) = watch.exit() {
            ctx.fail(
                Some(target),
                Phase::Waiting,
                format!("the runtime {}", exit.describe()),
            );
            return;
        }
        sleep(POLL).await;
    }
    ctx.fail(
        Some(target),
        Phase::Waiting,
        format!(
            "the runtime did not report healthy within {} seconds",
            DEADLINE.as_secs()
        ),
    );
}

async fn resume_service(
    app: &AppHandle,
    started: Instant,
    config_home: &str,
    deadline: Instant,
) -> ResumeOutcome {
    match crate::service_resume::resume_if_requested(app, config_home, deadline).await {
        None => ResumeOutcome::NotRequested,
        Some(Ok(())) => {
            report(
                app,
                started,
                Phase::Starting,
                Some("starting the background service this app stopped for its update".to_owned()),
            );
            ResumeOutcome::Started
        }
        Some(Err(reason)) => ResumeOutcome::Failed(format!(
            "the background service this app stopped for its update did not start ({reason}); run 'ocx service start' or 'ocx service uninstall', then choose Retry"
        )),
    }
}

enum AttachPlan {
    Guest(String),
    Ask,
    Refuse(String),
}

fn attach_plan(consent: ownership::Consent, answer: &resolve::Resolved, mode: Mode) -> AttachPlan {
    match (
        guest_or_ask(consent, answer, mode),
        answer.version_refusal(),
    ) {
        (AttachPlan::Guest(_), Some(warning)) => {
            AttachPlan::Refuse(refusal_detail(answer, warning))
        }
        (plan, _) => plan,
    }
}

pub(crate) fn declined_plan(answer: &resolve::Resolved) -> Result<String, String> {
    match answer.version_refusal() {
        Some(warning) => Err(refusal_detail(answer, warning)),
        None => Ok(format!(
            "a runtime was already listening and taking it over was declined, so this app is a guest on it{}",
            answer
                .skew_warning()
                .map(|warning| format!(" ({warning})"))
                .unwrap_or_default()
        )),
    }
}

fn refusal_detail(answer: &resolve::Resolved, warning: &str) -> String {
    format!(
        "a runtime was already listening, but it runs OpenCodex {} and this app bundles {}, so this app did not attach to it. {warning}",
        answer
            .liveness
            .version
            .as_deref()
            .unwrap_or("an unknown version"),
        answer.cli_version,
    )
}

fn guest_or_ask(consent: ownership::Consent, answer: &resolve::Resolved, mode: Mode) -> AttachPlan {
    let skew_note = || {
        answer
            .skew_warning()
            .map(|warning| format!(" ({warning})"))
            .unwrap_or_default()
    };
    match consent {
        ownership::Consent::Held => AttachPlan::Guest(format!(
            "a runtime was already listening and this installation already owns it{}",
            skew_note()
        )),
        ownership::Consent::Refuse => AttachPlan::Guest(format!(
            "a runtime was already listening; its recorded owner could not be read, so this app is a guest on it and asked nothing{}",
            skew_note()
        )),
        ownership::Consent::AskFirstTime | ownership::Consent::AskAgain => match &answer.takeover {
            resolve::Takeover::Blocked { reason, detail } => AttachPlan::Guest(format!(
                "a runtime was already listening, but taking it over is not available ({reason}: {detail}), so this app is a guest on it{}",
                skew_note()
            )),
            // Never offer a takeover that would downgrade a newer listening runtime.
            resolve::Takeover::Supported { .. }
                if answer.runtime_relation() == resolve::VersionRelation::ProxyNewer =>
            {
                AttachPlan::Guest(format!(
                    "a runtime was already listening and runs a newer OpenCodex than this app bundles ({}, this app {}), so taking it over would downgrade it; this app is a guest on it and asked nothing{}",
                    answer
                        .liveness
                        .version
                        .as_deref()
                        .unwrap_or("an unknown version"),
                    answer.cli_version,
                    skew_note()
                ))
            }
            resolve::Takeover::Supported { .. } if mode == Mode::Recover => AttachPlan::Guest(
                format!(
                    "a runtime was already listening when this app came back for its own, so the recovery attached as a guest and asked nothing{}",
                    skew_note()
                ),
            ),
            resolve::Takeover::Supported { .. } => AttachPlan::Ask,
        },
    }
}

pub(crate) async fn attach_as_guest(
    ctx: &RunCtx<'_>,
    target: &Target,
    proxy: &ProxyClient,
    endpoint: ProxyEndpoint,
    deadline: Instant,
    detail: String,
) {
    let app = ctx.app;
    ctx.report(Phase::Attaching, Some(detail));
    if bind(app, proxy, deadline).await.is_none() {
        ctx.fail(
            Some(target),
            Phase::Attaching,
            "the runtime answered but did not identify itself, so this app did not attach"
                .to_owned(),
        );
        return;
    }
    finish(app, ctx.started, endpoint);
}

/// One-time process registration: tray availability, login autostart, tray icon, and install id.
async fn register(app: &AppHandle, deadline: Instant) -> Registration {
    if let Some(done) = app
        .try_state::<Startup>()
        .and_then(|startup| startup.registration())
    {
        return done;
    }

    let tray = match tokio::time::timeout_at(
        deadline,
        tauri::async_runtime::spawn_blocking(tray_availability::detect),
    )
    .await
    {
        Ok(Ok(tray)) => tray,
        _ => TrayAvailability::assumed(),
    };

    // Apply login autostart before building the tray so its checkbox reflects the resulting state.
    let login = first_run::apply_start_at_login_default(app);
    first_run::adopt_launch_origin_argument(app);
    crate::cli_command::reconcile_on_launch(app);

    let verdict = if tray.is_available() && install_tray(app, deadline).await {
        TrayAvailability::Available
    } else {
        TrayAvailability::Unavailable
    };
    if let Some(coordinator) = app.try_state::<crate::exit::ExitCoordinator>() {
        coordinator.set_tray(verdict);
    }

    if let Some(window) = app.get_webview_window("main") {
        if shows_window(LaunchOrigin::detect(), verdict) {
            crate::window::show(&window);
        }
    }
    let registration = Registration {
        login,
        install_id: identity::install_id(app),
    };
    if let Some(startup) = app.try_state::<Startup>() {
        startup.remember_registration(registration.clone());
    }
    registration
}

/// Build the tray on the main thread (required by GTK on Linux).
async fn install_tray(app: &AppHandle, deadline: Instant) -> bool {
    let handle = app.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    if app
        .run_on_main_thread(move || {
            let _ = sender.send(crate::tray::install(&handle).map_err(|error| error.to_string()));
        })
        .is_err()
    {
        return false;
    }
    match tokio::time::timeout_at(deadline, receiver).await {
        Ok(Ok(Ok(()))) => true,
        Ok(Ok(Err(error))) => {
            crate::logging::log_once("the tray could not be installed", &error);
            false
        }
        _ => {
            crate::logging::log_once(
                "the tray could not be installed",
                "the main thread did not answer",
            );
            false
        }
    }
}

/// Reserve spawn in the exit coordinator so a concurrent quit is deferred and drains the new child.
fn spawn_runtime(
    app: &AppHandle,
    endpoint: ProxyEndpoint,
    watch: &SidecarWatch,
) -> Option<Result<(), String>> {
    let coordinator = app.try_state::<crate::exit::ExitCoordinator>()?;
    if !coordinator.begin_spawn() {
        return None;
    }
    let outcome = match sidecar::start(app, endpoint, watch) {
        Ok(child) => {
            if let Some(state) = app.try_state::<AppState>() {
                state.adopt(child);
            }
            Ok(())
        }
        Err(error) => Err(error),
    };
    if let Some(reason) = coordinator.finish_spawn() {
        crate::exit::drain_now(app, reason);
        return None;
    }
    Some(outcome)
}

/// Identify the answering listener before sending credentials and confirm process ownership.
async fn bind(app: &AppHandle, proxy: &ProxyClient, deadline: Instant) -> Option<RuntimeIdentity> {
    let identity = match tokio::time::timeout_at(deadline, proxy.identify()).await {
        Ok(Ok(identity)) => identity,
        _ => return None,
    };
    proxy.bind(identity);
    if let Some(state) = app.try_state::<AppState>() {
        state.confirm_ownership(identity);
    }
    Some(identity)
}

fn finish(app: &AppHandle, started: Instant, endpoint: ProxyEndpoint) {
    crate::tray::set_owned(
        app,
        app.try_state::<AppState>()
            .is_some_and(|state| state.owns_runtime()),
    );
    let path = format!(
        "/?desktop_session={}#/usage",
        app.state::<crate::updater::DesktopUpdateState>()
            .session_id()
    );
    let dashboard = endpoint.url(&path);
    let mut progress = Progress::new(Phase::Ready, elapsed(started));
    progress.dashboard = Some(dashboard.clone());
    if !emit(app, progress, None) {
        return;
    }
    app.state::<crate::updater::DesktopUpdateState>().wake();
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(true);
        let startup = app.try_state::<Startup>();
        let requested = startup
            .as_ref()
            .is_some_and(|startup| startup.dashboard_requested());
        let mode = startup
            .as_ref()
            .map_or(Mode::Launch, |startup| startup.mode());
        if crate::window::shows_cli_page(&window)
            || keeps_update_page(mode, crate::window::shows_update_page(&window))
        {
            return;
        }
        if loads_dashboard_on_ready(LaunchOrigin::detect(), visible, requested) {
            match startup {
                Some(startup) => {
                    navigate_once(&startup, &dashboard, |url| navigate_dashboard(&window, url));
                }
                None => {
                    navigate_dashboard(&window, &dashboard);
                }
            }
        }
    }
}

/// Show the window and navigate to the dashboard once Ready (or remember the request until Ready).
pub fn open_dashboard(app: &AppHandle) {
    let startup = app.try_state::<Startup>();
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if let Some(startup) = startup {
        startup.request_dashboard();
        if let Some(dashboard) = startup.ready_dashboard() {
            navigate_once(&startup, &dashboard, |url| navigate_dashboard(&window, url));
        }
    }
    crate::window::show(&window);
}

pub fn return_to_dashboard(app: &AppHandle) -> Result<(), String> {
    let dashboard = app
        .try_state::<Startup>()
        .and_then(|startup| startup.ready_dashboard());
    let window = app
        .get_webview_window("main")
        .ok_or("dashboard window is unavailable")?;
    return_ready_dashboard(dashboard.as_deref(), |url| navigate_dashboard(&window, url))?;
    crate::window::show(&window);
    Ok(())
}

fn return_ready_dashboard(
    dashboard: Option<&str>,
    navigate: impl FnOnce(&str) -> bool,
) -> Result<(), String> {
    let dashboard = dashboard.unwrap_or(if cfg!(target_os = "windows") {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    });
    if !navigate(dashboard) {
        return Err("dashboard could not be opened".into());
    }
    Ok(())
}

fn loads_dashboard_on_ready(origin: LaunchOrigin, window_visible: bool, requested: bool) -> bool {
    origin == LaunchOrigin::User || window_visible || requested
}

/// Keep the update page on screen during supervisor recovery so failed-install context stays visible.
fn keeps_update_page(mode: Mode, on_update_page: bool) -> bool {
    mode == Mode::Recover && on_update_page
}

fn navigate_once(startup: &Startup, dashboard: &str, navigate: impl FnOnce(&str) -> bool) -> bool {
    if !startup.should_navigate_dashboard() {
        return false;
    }
    if navigate(dashboard) {
        return true;
    }
    startup.navigation_failed();
    false
}

fn navigate_dashboard(window: &tauri::WebviewWindow, dashboard: &str) -> bool {
    // URL is resolved locally by this process, never supplied by page content.
    window
        .eval(format!("window.location.replace({dashboard:?})"))
        .is_ok()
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

/// Copyable diagnostic text displayed on the failure surface.
pub fn diagnostic(
    target: Option<(ProxyEndpoint, PathBuf)>,
    registration: &Registration,
    watch: &SidecarWatch,
    phase: Phase,
    reason: &str,
    elapsed_ms: u64,
) -> String {
    let mut lines = vec![
        format!(
            "OpenCodex desktop {} on {}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS
        ),
        format!("state: {}", phase.id()),
        format!("reason: {reason}"),
        format!("elapsed: {elapsed_ms}ms"),
    ];
    match target {
        Some((endpoint, home)) => {
            lines.push(format!("endpoint: {}", endpoint.url("")));
            lines.push(format!("home: {}", home.display()));
        }
        None => lines.push("endpoint: not resolved".to_owned()),
    }
    lines.push(format!("start at login: {}", registration.login.describe()));
    lines.push(format!(
        "installation id: {}",
        registration.install_id.as_deref().unwrap_or("not minted")
    ));
    lines.push(match watch.exit() {
        Some(exit) => format!("runtime process: {}", exit.describe()),
        None => "runtime process: still running or never started".to_owned(),
    });
    let output = watch.lines();
    if output.is_empty() {
        lines.push("runtime output: none".to_owned());
    } else {
        lines.push("runtime output:".to_owned());
        lines.extend(output.into_iter().map(|line| format!("  {line}")));
    }
    lines.join("\n")
}

pub(crate) fn report(app: &AppHandle, started: Instant, phase: Phase, detail: Option<String>) {
    let mut progress = Progress::new(phase, elapsed(started));
    progress.detail = detail;
    emit(app, progress, None);
}

/// Publish and emit one state atomically; drops reports once a terminal state is recorded.
pub(crate) fn emit(app: &AppHandle, mut progress: Progress, failed_in: Option<Phase>) -> bool {
    if let Some(startup) = app.try_state::<Startup>() {
        return startup.with_reporting(|| {
            if !startup.publish(&mut progress, failed_in) {
                return false;
            }
            let generation = startup.generation.load(Ordering::Acquire);
            if progress.phase == Phase::Ready.id() {
                crate::recovery::ready(
                    app,
                    generation,
                    app.try_state::<AppState>()
                        .is_some_and(|state| state.owns_runtime()),
                );
            } else if progress.phase == Phase::Failed.id() {
                crate::recovery::failed(app, generation);
            }
            let _ = app.emit(PHASE_EVENT, progress);
            true
        });
    }
    let _ = app.emit(PHASE_EVENT, progress);
    true
}

pub(crate) fn elapsed(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

#[cfg(test)]
#[path = "startup_tests.rs"]
mod extra_tests;

#[cfg(test)]
mod tests {
    use super::{navigate_once, Startup};

    #[test]
    fn explicit_dashboard_navigation_is_consumed_once_per_run() {
        let startup = Startup::new();
        let mut navigations = Vec::new();
        assert!(navigate_once(
            &startup,
            "http://127.0.0.1:10100/#/usage",
            |url| {
                navigations.push(url.to_string());
                true
            }
        ));
        assert!(!navigate_once(
            &startup,
            "http://127.0.0.1:10100/#/usage",
            |url| {
                navigations.push(url.to_string());
                true
            }
        ));
        assert_eq!(
            navigations,
            vec!["http://127.0.0.1:10100/#/usage".to_string()]
        );

        startup.restart();
        assert!(navigate_once(
            &startup,
            "http://127.0.0.1:10101/#/usage",
            |_| true
        ));
        assert!(!navigate_once(
            &startup,
            "http://127.0.0.1:10101/#/usage",
            |_| true
        ));
    }

    #[test]
    fn a_refused_dashboard_navigation_is_retried_on_the_next_open() {
        let startup = Startup::new();
        assert!(!navigate_once(
            &startup,
            "http://127.0.0.1:10100/#/usage",
            |_| false
        ));
        let mut attempts = 0;
        assert!(navigate_once(
            &startup,
            "http://127.0.0.1:10100/#/usage",
            |_| {
                attempts += 1;
                true
            }
        ));
        assert_eq!(attempts, 1);
        assert!(!navigate_once(
            &startup,
            "http://127.0.0.1:10100/#/usage",
            |_| true
        ));
    }

    #[test]
    fn an_open_during_startup_is_remembered_until_the_run_restarts() {
        let startup = Startup::new();
        assert!(!startup.dashboard_requested());
        assert_eq!(startup.ready_dashboard(), None);
        startup.request_dashboard();
        assert!(startup.dashboard_requested());
        startup.restart();
        assert!(!startup.dashboard_requested());
    }
}
