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
use std::{path::PathBuf, sync::atomic::Ordering};
use tauri::{AppHandle, Emitter, Manager};
use tokio::time::{sleep, sleep_until, Duration, Instant};

pub use crate::startup_types::{
    phase_list, waits_on_child, ConsentPrompt, LaunchOrigin, Mode, PhaseInfo, Registration,
    AUTOSTART_FLAG,
};

mod attachment;
mod dashboard;
mod state;

pub(crate) use attachment::declined_plan;
use attachment::{attach_plan, resume_service, AttachPlan};
pub(crate) use dashboard::navigate_dashboard;
#[cfg(test)]
use dashboard::return_ready_dashboard;
pub use dashboard::return_to_dashboard;
use dashboard::{keeps_update_page, loads_dashboard_on_ready, navigate_once};
use state::Live;
pub use state::{Phase, Startup};

/// Event the bootstrap page listens on.
pub const PHASE_EVENT: &str = "startup-phase";

/// Overall deadline for the entire startup sequence; every probe is bounded by remaining time.
pub const DEADLINE: Duration = Duration::from_secs(30);

pub(crate) const POLL: Duration = Duration::from_millis(250);

/// Whether this launch shows the main window.
/// Tray availability wins over autostart: a login launch hides only when a usable tray exists.
pub fn shows_window(origin: LaunchOrigin, tray: TrayAvailability) -> bool {
    !tray.is_available() || origin == LaunchOrigin::User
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

impl Startup {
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
    if let Some(queue) = app.try_state::<crate::import_link::ImportLinkQueue>() {
        queue.mark_not_ready();
    }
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
    if crate::import_link::mark_ready_and_deliver_cold_links(app, endpoint) {
        return;
    }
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

/// Claim the one-shot dashboard navigation flag for an explicit deep-link handoff so a concurrent
/// or later `open_dashboard` (Dock/tray/bare reopen) cannot clobber the active review route.
pub(crate) fn mark_dashboard_loaded(app: &AppHandle) -> bool {
    app.try_state::<Startup>()
        .is_some_and(|startup| startup.should_navigate_dashboard())
}

pub(crate) fn release_dashboard_loaded(app: &AppHandle) {
    if let Some(startup) = app.try_state::<Startup>() {
        startup.navigation_failed();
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
mod navigation_tests;

#[cfg(test)]
mod tests {
    use super::{navigation_tests, Startup};

    #[test]
    fn explicit_dashboard_navigation_is_consumed_once_per_run() {
        navigation_tests::consumed_once_per_run(Startup::new());
    }

    #[test]
    fn a_refused_dashboard_navigation_is_retried_on_the_next_open() {
        navigation_tests::retry_after_refusal(Startup::new());
    }

    #[test]
    fn an_open_during_startup_is_remembered_until_the_run_restarts() {
        navigation_tests::remember_open_until_restart(Startup::new());
    }
}
